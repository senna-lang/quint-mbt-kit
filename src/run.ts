// `run`: generate fresh traces with the configured seed (or a new one), add the
// committed regression traces, and run the replay test on all of them. On
// failure, use the reported trace names or a bounded search for a failure in
// isolation. One repeatably failing fresh trace can be shrunk and kept as a
// regression, so that once committed it is replayed whatever the seed.
// With `pool`, Quint generates that many traces and only the `traces` that cover
// the most are replayed (see coverage.ts).

import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Config, type Corpus, UsageError } from "./config.ts";
import { count, type ItfTrace, report, select, unitsOf } from "./coverage.ts";
import { replaySteps, revalidate } from "./model.ts";
import { capture, quintCommand, runExitCode } from "./toolchain.ts";

export class CheckFailure extends Error {
  override name = "CheckFailure";
}

type Log = (line: string) => void;

const SEED = /^(?:0x[0-9a-fA-F]+|\d+)$/;
const MAX_SAMPLES = /^--(?:max-samples|maxSamples)(?:=|$)/;
const TRACE_FILE = /^trace_(\d+)\.itf\.json$/;
const compareTraceNumbers = (a: string, b: string) => Number(TRACE_FILE.exec(a)![1]) - Number(TRACE_FILE.exec(b)![1]);
const REGRESSION_PREFIX = "regression_";
/** `#meta` fields that change between identical runs or machines. */
const VOLATILE_META = ["description", "timestamp", "source"];

export function newSeed(): string {
  return `0x${randomBytes(8).toString("hex")}`;
}

/**
 * Runs `quint run --mbt` into `dir`, returning the selected files and their
 * coverage along with generation metrics. Fails on a Quint error or, if
 * required, an unreached observation.
 */
async function generate(config: Config, corpus: Corpus, seed: string, dir: string, measure: boolean, log: Log) {
  const requested = String(corpus.pool ?? corpus.traces);
  const args = ["run", corpus.spec, ...corpus.args];
  if (!corpus.args.some((arg) => MAX_SAMPLES.test(arg))) args.push("--max-samples", requested);
  args.push("--mbt", "--seed", seed, "--n-traces", requested, "--out-itf", join(dir, "trace_{seq}.itf.json"));
  const quint = quintCommand(config.quint, args);
  const started = measure ? performance.now() : 0;
  const { code, output } = await capture(...quint);
  const generateMs = measure ? performance.now() - started : 0;
  if (code !== 0) throw new CheckFailure(`quint run failed for ${corpus.name} with seed ${seed} (exit ${code}):\n${output}`);
  const lines = output.split("\n");
  for (const line of lines) if (/^\[(?:ok|warning)\]|was observed in/.test(line)) log(line);
  const required = corpus.requireObservations;
  if (required) {
    if (!lines.some((l) => l.startsWith("Observations:"))) {
      throw new CheckFailure(
        `${corpus.name}: Quint reported no observations; define \`observation\`s and keep --verbosity at 2 or more`,
      );
    }
    // Quint counts them: "<name> was observed in <n> trace(s) out of <m> explored (<p>%)".
    const observed = new Map<string, { n: number; m: number }>();
    for (const l of lines) {
      const m = /^(\S+) was observed in (\d+) trace\(s\) out of (\d+) explored/.exec(l);
      if (m) observed.set(m[1]!, { n: Number(m[2]), m: Number(m[3]) });
    }
    const short: string[] = [];
    for (const name of Object.keys(required.byName)) {
      if (!observed.has(name)) throw new UsageError(`${corpus.name}: requireObservations names ${name}, which Quint did not report`);
    }
    for (const [name, { n, m }] of observed) {
      const min = required.byName[name] ?? required.all;
      if (n === 0) short.push(`${name} in no trace`);
      else if (n / m < min) short.push(`${name} in ${n} of ${m} traces, below the required ${min * 100}%`);
    }
    if (short.length > 0) {
      throw new CheckFailure(`${corpus.name}: with seed ${seed}, Quint observed ${short.join("; ")}`);
    }
  }
  const files = await itfFiles(dir);
  const units = await unitsIn(dir, files);
  let fresh = files;
  let poolCounts: Map<string, number> | undefined;
  let counts: Map<string, number>;
  if (corpus.pool === undefined) {
    counts = count(units);
  } else {
    const picked = new Set(select(units, corpus.traces));
    fresh = [];
    for (const [i, file] of files.entries()) {
      if (picked.has(i)) fresh.push(file);
      else await rm(join(dir, file));
    }
    poolCounts = count(units);
    counts = count([...picked].map((i) => units[i]!));
    log(`replaying ${picked.size} of ${files.length} generated traces, chosen for coverage`);
  }
  log(report(counts, poolCounts));
  const coverage = { replayed: Object.fromEntries(counts), pool: poolCounts && Object.fromEntries(poolCounts) };
  await writeFile(join(dir, COVERAGE_FILE), JSON.stringify(coverage, null, 2));
  return { fresh, generated: files.length, coverage, generateMs };
}

const COVERAGE_FILE = "coverage.json";

async function unitsIn(dir: string, files: readonly string[]): Promise<Set<string>[]> {
  const units: Set<string>[] = [];
  // Quint wrote these files, so their shape is the ITF it documents.
  for (const file of files) units.push(unitsOf(JSON.parse(await readFile(join(dir, file), "utf8")) as ItfTrace));
  return units;
}

/** Prints the coverage of the traces already in `dir`. */
export async function coverageOf(dir: string, log: Log): Promise<void> {
  const files = await itfFiles(dir);
  if (files.length === 0) throw new UsageError(`no *.itf.json files in ${dir}`);
  log(`${files.length} traces`);
  log(report(count(await unitsIn(dir, files)), undefined));
}

async function itfFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => []);
  return names.filter((n) => n.endsWith(".itf.json")).sort();
}

/** Saves a failed fresh trace under the regressions directory, recording where it came from. */
async function saveRegression(
  config: Config,
  corpus: Corpus,
  seed: string,
  file: string,
  doc: Record<string, unknown>,
): Promise<string> {
  const meta = Object.fromEntries(
    Object.entries((doc["#meta"] ?? {}) as Record<string, unknown>).filter(([k]) => !VOLATILE_META.includes(k)),
  );
  meta["quint-mbt-kit"] = { quint: config.quint, spec: corpus.specPath, seed, trace: file };
  await mkdir(corpus.regressions, { recursive: true });
  const target = join(corpus.regressions, `${seed}_${file}`);
  await writeFile(target, `${JSON.stringify({ ...doc, "#meta": meta }, null, 2)}\n`);
  return target;
}

/** The test command and the environment every invocation of it gets. */
interface Replay {
  readonly program: string;
  readonly args: readonly string[];
  readonly seed: string;
}

const FAILED_LIST = "failed.txt";

function replayEnv(replay: Replay, dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    QUINT_MBT_KIT_TRACES: dir,
    QUINT_MBT_KIT_FAILED: join(dir, FAILED_LIST),
    QUINT_MBT_KIT_SEED: replay.seed,
  };
}

const argsFor = (replay: Replay, dir: string) => replay.args.map((a) => a.replaceAll("{dir}", dir));

/** How many extra replays removing steps may spend, on top of the prefix searches. */
const REMOVAL_REPLAYS = 30;

/** Maximum singleton probes when the batch reports no actionable trace names. */
const FALLBACK_PROBES = 10;

type TraceState = Record<string, unknown>;

/** Replays one trace, edited or not, as the only trace in a scratch directory. */
interface AloneReplay {
  exitCode(states: readonly TraceState[]): Promise<number | null>;
  fails(states: readonly TraceState[]): Promise<boolean>;
  readonly replays: number;
}

function aloneReplay(replay: Replay, file: string, doc: Record<string, unknown>, expectedExitCode?: number): AloneReplay {
  let replays = 0;
  async function exitCode(states: readonly TraceState[]): Promise<number | null> {
    replays++;
    const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-alone-"));
    try {
      await writeFile(join(dir, file), JSON.stringify({ ...doc, states }));
      return await runExitCode(replay.program, argsFor(replay, dir), "ignore", replayEnv(replay, dir));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return {
    get replays() {
      return replays;
    },
    exitCode,
    async fails(states) {
      const code = await exitCode(states);
      return expectedExitCode === undefined ? code !== 0 : code === expectedExitCode;
    },
  };
}

interface TraceReplay {
  readonly file: string;
  readonly doc: ItfTrace & Record<string, unknown>;
  readonly alone: AloneReplay;
  readonly expectedExitCode: number | undefined;
}

async function traceReplay(replay: Replay, dir: string, file: string, expectedExitCode?: number): Promise<TraceReplay> {
  const doc = JSON.parse(await readFile(join(dir, file), "utf8")) as TraceReplay["doc"];
  return { file, doc, alone: aloneReplay(replay, file, doc, expectedExitCode), expectedExitCode };
}

/** Looks for an isolated failure that matches the batch and a stable passing control. */
async function fallbackTrace(
  replay: Replay,
  dir: string,
  regressions: readonly string[],
  fresh: string[],
  batchExitCode: number,
  reproduce: number,
  log: Log,
): Promise<TraceReplay | undefined> {
  const total = regressions.length + fresh.length;
  const limit = Math.min(FALLBACK_PROBES, total);
  let examined = 0;
  const failing: TraceReplay[] = [];
  const passing: TraceReplay[] = [];
  let controlConfirmed = false;
  let unstableControl = false;
  let otherFailure = false;
  let signaled = false;
  try {
    while (examined < limit) {
      if (examined === regressions.length) fresh.sort(compareTraceNumbers);
      const file = examined < regressions.length
        ? REGRESSION_PREFIX + regressions[examined]!
        : fresh[examined - regressions.length]!;
      const trace = await traceReplay(replay, dir, file, batchExitCode);
      const code = await trace.alone.exitCode(trace.doc.states);
      examined++;
      if (code === batchExitCode) failing.push(trace);
      else if (code === 0) {
        if (!controlConfirmed) passing.push(trace);
      } else if (code === null) signaled = true;
      else otherFailure = true;

      // Spend confirmation replays only once there is a candidate for each outcome.
      while (!controlConfirmed && failing.length > 0) {
        const control = passing.shift();
        if (!control) break;
        let passed = 0;
        for (let i = 0; i < reproduce; i++) {
          if (await control.alone.exitCode(control.doc.states) === 0) passed++;
        }
        controlConfirmed = passed === reproduce;
        if (!controlConfirmed) {
          unstableControl = true;
          log(`fallback: control ${control.file} did not pass consistently (${passed} of ${reproduce} confirmation replays passed)`);
        }
      }
      if (!controlConfirmed) continue;
      for (let match = failing.shift(); match; match = failing.shift()) {
        const failed = await failures(match.alone, match.doc.states, reproduce);
        if (failed === reproduce) return match;
        log(
          `fallback: ${match.file} did not reliably reproduce batch exit ${batchExitCode} ` +
            `(${failed} of ${reproduce} confirmation replays matched); not saved`,
        );
      }
    }
  } finally {
    const limited = examined === FALLBACK_PROBES && examined < total ? " (probe limit reached)" : "";
    log(`fallback examined ${examined}/${total} traces${limited}`);
  }

  const firstMatch = failing[0];
  if (controlConfirmed) {
    log(`fallback unresolved: no isolated trace reliably reproduced batch exit ${batchExitCode}`);
  } else if (unstableControl) {
    log("fallback unresolved: no isolated trace passed consistently as a control");
  } else if (firstMatch) {
    log(`fallback unresolved: ${firstMatch.file} matched batch exit ${batchExitCode}, but no isolated trace passed as a control`);
  } else {
    const noMatch = `no isolated trace matched batch exit ${batchExitCode}`;
    if (signaled) log(`fallback unresolved: ${noMatch}; at least one singleton replay terminated by signal`);
    else if (otherFailure) log(`fallback unresolved: ${noMatch}; nonzero singleton exits differed from the batch`);
    else if (passing.length === 0) log(`fallback unresolved: ${noMatch}; there were no batch traces to examine`);
    else log(`fallback: ${noMatch}; all examined traces passed, so the failure may require multiple traces`);
  }
  return undefined;
}

/** How many of `times` replays alone fail. */
async function failures(alone: AloneReplay, states: readonly TraceState[], times: number): Promise<number> {
  let failed = 0;
  for (let i = 0; i < times; i++) if (await alone.fails(states)) failed++;
  return failed;
}

/**
 * Shrinks a failed trace in two ways, keeping only what still fails:
 * - cut it after its first failing step. For reported names every prefix reaching
 *   that step should also fail, so binary search finds it in about log2(steps)
 *   replays. For fallback the exact batch exit can come and go, so try prefixes
 *   from shortest to longest.
 * - remove steps in between, ddmin style: windows of half the middle steps, then
 *   smaller. Removing a step changes every later state, so Quint replays each
 *   candidate's remaining steps first (model.ts); only candidates that are still
 *   behaviours of the model, now with the states Quint reached, go to the test.
 * Each decision rests on one replay, so the caller confirms the result.
 */
async function shrink(
  config: Config,
  corpus: Corpus,
  trace: TraceReplay,
  log: Log,
): Promise<readonly TraceState[]> {
  const { file, doc: { states: original }, alone, expectedExitCode } = trace;
  const cutAfterFirstFailure = async (states: readonly TraceState[]): Promise<readonly TraceState[]> => {
    if (expectedExitCode !== undefined) {
      for (let length = 1; length < states.length; length++) {
        const prefix = states.slice(0, length);
        if (await alone.fails(prefix)) return prefix;
      }
      return states;
    }
    let lo = 1;
    let hi = states.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await alone.fails(states.slice(0, mid))) hi = mid;
      else lo = mid + 1;
    }
    return states.slice(0, hi);
  };
  const removeSteps = async (start: readonly TraceState[]): Promise<readonly TraceState[]> => {
    let states = start;
    let budget = REMOVAL_REPLAYS;
    let size = Math.max(1, Math.floor((states.length - 2) / 2));
    while (size >= 1 && states.length > 2 && budget > 0) {
      // Windows over the middle steps: the initial state and the failing last step stay.
      const candidates: TraceState[][] = [];
      for (let i = 1; i < states.length - 1; i += size) {
        candidates.push([...states.slice(0, i), ...states.slice(Math.min(i + size, states.length - 1))]);
      }
      const ran = await replaySteps(config, corpus, candidates.map((s, j) => ({ name: String(j), states: s })));
      const unchecked = [...ran.values()].find((r) => r.kind === "unchecked");
      if (unchecked?.kind === "unchecked") {
        log(`${file}: steps are not removed, since Quint cannot replay them: ${unchecked.reason}`);
        return states;
      }
      let accepted: TraceState[] | undefined;
      for (const j of candidates.keys()) {
        const r = ran.get(String(j));
        if (r?.kind !== "ran") continue;
        if (budget-- <= 0) break;
        if (await alone.fails(r.states)) {
          accepted = r.states;
          break;
        }
      }
      if (accepted) {
        states = accepted;
        size = Math.min(size, Math.max(1, Math.floor((states.length - 2) / 2)));
      } else {
        size = Math.floor(size / 2);
      }
    }
    return states;
  };

  const before = alone.replays;
  const cut = await cutAfterFirstFailure(original);
  const removed = await removeSteps(cut);
  const states = removed.length < cut.length ? await cutAfterFirstFailure(removed) : removed;
  log(
    `${file}: ${original.length - 1} steps → ${cut.length - 1} after the first failure` +
      ` → ${states.length - 1} without the steps it did not need (${alone.replays - before} replays)`,
  );
  return states;
}

/**
 * Fails before any replay when a committed regression trace no longer fits the
 * model: a step is no longer enabled, or the model now reaches other states. Such
 * a trace would fail the replay test for a reason that has nothing to do with the
 * code. A trace that cannot be rebuilt as Quint is reported and still replayed.
 */
async function checkRegressions(config: Config, corpus: Corpus, files: readonly string[], log: Log): Promise<void> {
  const traces = [];
  for (const name of files) {
    // Regression traces are ITF files quint-mbt-kit saved from Quint's output.
    const doc = JSON.parse(await readFile(join(corpus.regressions, name), "utf8")) as ItfTrace;
    traces.push({ name, states: doc.states });
  }
  const verdicts = await revalidate(config, corpus, traces);
  const stale: string[] = [];
  for (const [name, v] of verdicts) {
    if (v.kind === "impossible") stale.push(`${name}: step ${v.step} is no longer possible in the model`);
    else if (v.kind === "changed") stale.push(`${name}: the model now reaches other states from step ${v.step}`);
    else if (v.kind === "unchecked") log(`regression trace not rechecked against the model: ${name}\n${v.reason}`);
  }
  if (stale.length > 0) {
    throw new CheckFailure(
      `regression traces that no longer fit the model:\n  ${stale.join("\n  ")}\n` +
        `delete each one, or reproduce its scenario with the current model and save that instead`,
    );
  }
  const valid = [...verdicts.values()].filter((v) => v.kind === "valid").length;
  if (files.length > 0) log(`${valid} of ${files.length} regression traces still fit the model`);
}

/** Confirms the original failure for a trace explicitly named by the driver. */
async function confirmReported(trace: TraceReplay, n: number, log: Log): Promise<boolean> {
  const { file, doc, alone } = trace;
  const failed = await failures(alone, doc.states, n);
  if (failed === 0) {
    log(
      `${file} passed all ${n} replays on its own, so it is not saved: it fails only together with ` +
        `other traces; look for state the driver keeps from one trace to the next`,
    );
    return false;
  }
  if (failed < n) {
    log(
      `${file} is flaky: replayed on its own it failed ${failed} of ${n} times, so it is not saved; ` +
        `look for nondeterminism (time, threads, randomness, I/O) in the driver or the code`,
    );
    return false;
  }
  return true;
}

/** Shrinks a confirmed original, keeping it whole if the shorter trace is less reliable. */
async function shrinkConfirmed(config: Config, corpus: Corpus, trace: TraceReplay, log: Log): Promise<Record<string, unknown>> {
  const { file, doc, alone, expectedExitCode } = trace;
  const n = corpus.reproduce;
  const original = doc.states;
  const shrunk = await shrink(config, corpus, trace, log);
  if (shrunk.length === original.length) return doc;
  const again = await failures(alone, shrunk, n);
  if (again < n) {
    const result = expectedExitCode === undefined
      ? `failed ${again} of ${n} replays`
      : `matched batch exit ${expectedExitCode} in ${again} of ${n} replays`;
    log(`the shrunk ${file} ${result}, so the whole trace is saved instead`);
    return doc;
  }
  return { ...doc, states: shrunk };
}

/**
 * Provides traces, then runs `command` with `{dir}` in its arguments replaced by
 * the trace directory. Resolves to the command's exit code, or 1 on a signal.
 */
export async function run(
  config: Config,
  corpus: Corpus,
  command: readonly string[],
  options: { readonly seed: string; readonly shrink: boolean; readonly reportFile: string | undefined },
  log: Log,
): Promise<number> {
  const [program, ...args] = command;
  const { seed, reportFile } = options;
  const measure = reportFile !== undefined;
  if (program === undefined) throw new UsageError("run needs a command after --");
  if (!SEED.test(seed)) throw new UsageError(`seed must be a decimal or 0x-prefixed hex number, got ${seed}`);
  const replay: Replay = { program, args, seed };

  const regressions = await itfFiles(corpus.regressions);
  const batchStarted = measure ? performance.now() : 0;
  await checkRegressions(config, corpus, regressions, log);
  const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-"));
  log(`${corpus.name}: seed ${seed}`);
  const { fresh, generated, coverage, generateMs } = await generate(config, corpus, seed, dir, measure, log);
  for (const file of regressions) await copyFile(join(corpus.regressions, file), join(dir, REGRESSION_PREFIX + file));
  log(`${corpus.traces} fresh and ${regressions.length} regression traces in ${dir}`);

  const replayArgs = argsFor(replay, dir);
  const env = replayEnv(replay, dir);
  const replayStarted = measure ? performance.now() : 0;
  const code = await runExitCode(program, replayArgs, "inherit", env);
  try {
    if (reportFile !== undefined) {
      const ended = performance.now();
      await writeFile(reportFile, JSON.stringify({
        version: 1,
        corpus: corpus.name,
        quint: config.quint,
        seed,
        requested: { traces: corpus.traces, pool: corpus.pool ?? null },
        counts: { generated, selected: fresh.length, regressions: regressions.length },
        coverage,
        timingMs: { generate: generateMs, replay: ended - replayStarted, batch: ended - batchStarted },
        replayExitCode: code,
      }, null, 2) + "\n");
    }
  } catch (error) {
    if (code === 0) throw error;
    log(`could not write run report ${reportFile}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (code === 0) await rm(dir, { recursive: true, force: true });
  }
  if (code === 0) return 0;

  try {
    const reported = await readFile(join(dir, FAILED_LIST), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const names = new Set(reported.split("\n").map((l) => basename(l.trim())).filter((l) => l !== ""));
    const freshFailed: string[] = [];
    let regressionFailed = false;
    if (names.size > 0) {
      const batchNames = new Set(fresh);
      for (const file of regressions) batchNames.add(REGRESSION_PREFIX + file);
      for (const name of names) {
        const inBatch = batchNames.has(name);
        if (inBatch && name.startsWith(REGRESSION_PREFIX)) {
          regressionFailed = true;
          log(`regression trace still fails: ${name.slice(REGRESSION_PREFIX.length)}`);
        } else if (inBatch && TRACE_FILE.test(name)) freshFailed.push(name);
        else log(`ignored unknown trace in $QUINT_MBT_KIT_FAILED: ${name}`);
      }
    }
    // One failing run usually shows one bug in many traces; keep one, cut to where it first fails.
    const first = freshFailed.sort(compareTraceNumbers)[0];
    if (regressionFailed) {
      if (first) log(`${freshFailed.length} fresh traces failed too; none saved, since a committed regression trace already fails`);
    } else {
      let trace: TraceReplay | undefined;
      if (first) {
        log(`${freshFailed.length} fresh traces failed`);
        const reportedTrace = await traceReplay(replay, dir, first);
        if (await confirmReported(reportedTrace, corpus.reproduce, log)) trace = reportedTrace;
      } else if (code === null) {
        log("fallback unresolved: the batch terminated by signal and reported no actionable trace names");
      } else {
        log(`the test listed no failed traces from the batch in $QUINT_MBT_KIT_FAILED; trying fallback isolation`);
        trace = await fallbackTrace(replay, dir, regressions, fresh, code, corpus.reproduce, log);
      }
      if (trace) {
        if (trace.file.startsWith(REGRESSION_PREFIX)) {
          log(`fallback: regression trace still fails: ${trace.file.slice(REGRESSION_PREFIX.length)}`);
        } else {
          const kept = options.shrink ? await shrinkConfirmed(config, corpus, trace, log) : trace.doc;
          log(`saved ${await saveRegression(config, corpus, seed, trace.file, kept)}`);
        }
      }
    }
  } catch (error) {
    log(`post-failure diagnostics failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  log(`traces kept in ${dir}; rerun with --seed ${seed}`);
  return code ?? 1;
}
