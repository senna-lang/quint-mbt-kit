// `run`: generate fresh traces with the configured seed (or a new one), add the
// committed regression traces, and run the replay test on all of them. When the
// test fails and lists the fresh traces that failed in $QUINT_MBT_KIT_FAILED, one
// of them is cut to its first failing step and saved into the regressions
// directory, so that once committed every later run replays it whatever the seed.
// With `pool`, Quint generates that many traces and only the `traces` that cover
// the most are replayed (see coverage.ts).

import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Config, type Corpus, UsageError } from "./config.ts";
import { count, type ItfTrace, report, select, unitsOf } from "./coverage.ts";
import { replaySteps, revalidate } from "./model.ts";
import { capture, inherit, quintCommand } from "./toolchain.ts";

export class CheckFailure extends Error {
  override name = "CheckFailure";
}

type Log = (line: string) => void;

const SEED = /^(?:0x[0-9a-fA-F]+|\d+)$/;
const TRACE_FILE = /^trace_(\d+)\.itf\.json$/;
const REGRESSION_PREFIX = "regression_";
/** `#meta` fields that change between identical runs or machines. */
const VOLATILE_META = ["description", "timestamp", "source"];

export function newSeed(): string {
  return `0x${randomBytes(8).toString("hex")}`;
}

/**
 * Runs `quint run --mbt` into `dir`, keeping `corpus.traces` of them, and reports
 * their coverage. Fails on a Quint error or, if required, an unreached observation.
 */
async function generate(config: Config, corpus: Corpus, seed: string, dir: string, log: Log): Promise<void> {
  const { code, output } = await capture(
    ...quintCommand(config.quint, [
      "run",
      corpus.spec,
      ...corpus.args,
      "--mbt",
      "--seed",
      seed,
      "--n-traces",
      String(corpus.pool ?? corpus.traces),
      "--out-itf",
      join(dir, "trace_{seq}.itf.json"),
    ]),
  );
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
  if (corpus.pool === undefined) {
    const counts = count(units);
    log(report(counts, undefined));
    await writeFile(join(dir, COVERAGE_FILE), JSON.stringify({ replayed: Object.fromEntries(counts) }, null, 2));
    return;
  }
  const picked = new Set(select(units, corpus.traces));
  for (const [i, file] of files.entries()) if (!picked.has(i)) await rm(join(dir, file));
  const poolCounts = count(units);
  const counts = count([...picked].map((i) => units[i]!));
  log(`replaying ${picked.size} of ${files.length} generated traces, chosen for coverage`);
  log(report(counts, poolCounts));
  await writeFile(
    join(dir, COVERAGE_FILE),
    JSON.stringify({ replayed: Object.fromEntries(counts), pool: Object.fromEntries(poolCounts) }, null, 2),
  );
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

type TraceState = Record<string, unknown>;

/** Replays one trace, edited or not, as the only trace in a scratch directory. */
interface AloneReplay {
  fails(states: readonly TraceState[]): Promise<boolean>;
  readonly replays: number;
}

function aloneReplay(replay: Replay, file: string, doc: Record<string, unknown>): AloneReplay {
  let replays = 0;
  return {
    get replays() {
      return replays;
    },
    async fails(states) {
      replays++;
      const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-alone-"));
      try {
        await writeFile(join(dir, file), JSON.stringify({ ...doc, states }));
        return (await capture(replay.program, argsFor(replay, dir), replayEnv(replay, dir))).code !== 0;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** How many of `times` replays alone fail. */
async function failures(alone: AloneReplay, states: readonly TraceState[], times: number): Promise<number> {
  let failed = 0;
  for (let i = 0; i < times; i++) if (await alone.fails(states)) failed++;
  return failed;
}

/**
 * Shrinks a failed trace in two ways, keeping only what still fails:
 * - cut it after its first failing step. Every prefix of a trace is a behaviour of
 *   the model, and a replay that fails at step k fails for every prefix reaching k,
 *   so a binary search over the prefix length finds k in about log2(steps) replays.
 * - remove steps in between, ddmin style: windows of half the middle steps, then
 *   smaller. Removing a step changes every later state, so Quint replays each
 *   candidate's remaining steps first (model.ts); only candidates that are still
 *   behaviours of the model, now with the states Quint reached, go to the test.
 * Each decision rests on one replay, so the caller confirms the result.
 */
async function shrink(
  config: Config,
  corpus: Corpus,
  alone: AloneReplay,
  file: string,
  original: readonly TraceState[],
  log: Log,
): Promise<TraceState[]> {
  const cutAfterFirstFailure = async (states: readonly TraceState[]): Promise<TraceState[]> => {
    let lo = 1;
    let hi = states.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await alone.fails(states.slice(0, mid))) hi = mid;
      else lo = mid + 1;
    }
    return states.slice(0, hi);
  };
  const removeSteps = async (start: TraceState[]): Promise<TraceState[]> => {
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

/**
 * Decides what of a failed trace to save. A regression trace is only worth keeping
 * if it fails every time it is replayed on its own, so the trace is first replayed
 * alone `corpus.reproduce` times (like Hypothesis's flaky check): if it never fails
 * alone, the failure needs the other traces of the run; if it fails only sometimes,
 * something in the driver or the code is nondeterministic. Neither is saved. A
 * shrunk trace is confirmed the same way, and the whole trace is kept if it fails
 * less reliably than the original.
 */
async function trustworthy(
  config: Config,
  corpus: Corpus,
  replay: Replay,
  file: string,
  doc: Record<string, unknown>,
  shrinkIt: boolean,
  log: Log,
): Promise<Record<string, unknown> | undefined> {
  const alone = aloneReplay(replay, file, doc);
  const original = doc.states as TraceState[];
  const n = corpus.reproduce;
  const failed = await failures(alone, original, n);
  if (failed === 0) {
    log(
      `${file} passed all ${n} replays on its own, so it is not saved: it fails only together with ` +
        `other traces; look for state the driver keeps from one trace to the next`,
    );
    return undefined;
  }
  if (failed < n) {
    log(
      `${file} is flaky: replayed on its own it failed ${failed} of ${n} times, so it is not saved; ` +
        `look for nondeterminism (time, threads, randomness, I/O) in the driver or the code`,
    );
    return undefined;
  }
  if (!shrinkIt) return doc;
  const shrunk = await shrink(config, corpus, alone, file, original, log);
  if (shrunk.length === original.length) return doc;
  const again = await failures(alone, shrunk, n);
  if (again < n) {
    log(`the shrunk ${file} failed ${again} of ${n} replays, so the whole trace is saved instead`);
    return doc;
  }
  return { ...doc, states: shrunk };
}

/**
 * Provides traces, then runs `command` with `{dir}` in its arguments replaced by
 * the trace directory. Resolves to the command's exit code.
 */
export async function run(
  config: Config,
  corpus: Corpus,
  command: readonly string[],
  options: { readonly seed: string; readonly shrink: boolean },
  log: Log,
): Promise<number> {
  const [program, ...args] = command;
  const { seed } = options;
  if (program === undefined) throw new UsageError("run needs a command after --");
  if (!SEED.test(seed)) throw new UsageError(`seed must be a decimal or 0x-prefixed hex number, got ${seed}`);
  const replay: Replay = { program, args, seed };

  const regressions = await itfFiles(corpus.regressions);
  await checkRegressions(config, corpus, regressions, log);
  const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-"));
  log(`${corpus.name}: seed ${seed}`);
  await generate(config, corpus, seed, dir, log);
  for (const file of regressions) await copyFile(join(corpus.regressions, file), join(dir, REGRESSION_PREFIX + file));
  log(`${corpus.traces} fresh and ${regressions.length} regression traces in ${dir}`);

  const code = await inherit(program, argsFor(replay, dir), replayEnv(replay, dir));
  if (code === 0) {
    await rm(dir, { recursive: true, force: true });
    return 0;
  }

  const reported = await readFile(join(dir, FAILED_LIST), "utf8").catch(() => undefined);
  if (reported === undefined) {
    log(`the test listed no failed traces in $QUINT_MBT_KIT_FAILED, so none were saved`);
  } else {
    const names = new Set(reported.split("\n").map((l) => basename(l.trim())).filter((l) => l !== ""));
    const fresh: string[] = [];
    let regressionFailed = false;
    for (const name of names) {
      if (name.startsWith(REGRESSION_PREFIX)) {
        regressionFailed = true;
        log(`regression trace still fails: ${name.slice(REGRESSION_PREFIX.length)}`);
      } else if (!TRACE_FILE.test(name)) log(`ignored unknown trace in $QUINT_MBT_KIT_FAILED: ${name}`);
      else fresh.push(name);
    }
    // One failing run usually shows one bug in many traces; keep one, cut to where it first fails.
    const first = fresh.sort((a, b) => Number(TRACE_FILE.exec(a)![1]) - Number(TRACE_FILE.exec(b)![1]))[0];
    if (first && regressionFailed) {
      log(`${fresh.length} fresh traces failed too; none saved, since a committed regression trace already fails`);
    } else if (first) {
      log(`${fresh.length} fresh traces failed`);
      const doc = JSON.parse(await readFile(join(dir, first), "utf8")) as Record<string, unknown>;
      const kept = await trustworthy(config, corpus, replay, first, doc, options.shrink, log);
      if (kept) log(`saved ${await saveRegression(config, corpus, seed, first, kept)}`);
    }
  }
  log(`traces kept in ${dir}; rerun with --seed ${seed}`);
  return code;
}
