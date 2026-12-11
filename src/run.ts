// `run`: take fresh traces, generated here with the configured seed or --seed,
// or supplied as a directory of ITF files another generator wrote (--itf), add
// the committed regression traces, and run the replay test on all of them. On
// failure, use reported trace names, structured comparison records, or a bounded
// search for a failure in isolation. One repeatably failing fresh trace is saved
// before shrinking and kept as a regression, so that once committed it is
// replayed whatever the seed.

import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type Config, type Corpus, type ObservationRequirement, UsageError } from "./config.ts";
import { type ItfTrace, report, unitsOf } from "./coverage.ts";
import { replaySteps, revalidate } from "./model.ts";
import { capture, quintCommand, runCaptured, runExitCode } from "./toolchain.ts";

export class CheckFailure extends Error {
  override name = "CheckFailure";
}

type Log = (line: string) => void;

const SEED = /^(?:0x[0-9a-fA-F]+|\d+)$/;
const MAX_SAMPLES = /^--(?:max-samples|maxSamples)(?:=|$)/;
/** Fresh traces in trace order: `trace_2` before `trace_10`, and the same for names another generator chose. */
const compareTraceNames = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
const REGRESSION_PREFIX = "regression_";
/** `#meta` fields that change between identical runs or machines. */
const VOLATILE_META = ["description", "timestamp", "source"];

/** Where the fresh traces come from. */
export type Source =
  /** Generated here. `fixedSeed`: no --seed was given, so the corpus's configured seed was used. */
  | { readonly kind: "generate"; readonly seed: string; readonly fixedSeed: boolean }
  /**
   * ITF files another generator wrote. `seed` is the generator's seed, recorded
   * when given; `observations` is the output of the `quint run` that wrote them.
   */
  | { readonly kind: "itf"; readonly dir: string; readonly seed?: string; readonly observations?: string };

/** Lines of Quint's run output worth showing. */
const QUINT_REPORT = /^\[(?:ok|warning)\]|was observed in/;

/** A command-line word as a POSIX shell reads it back. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The arguments that reproduce a run's fresh traces: the only place that spells them out. */
function rerunHint(source: Source): string {
  if (source.kind === "generate") return `--seed ${source.seed}`;
  const words = ["--itf", source.dir];
  if (source.seed !== undefined) words.push("--seed", source.seed);
  if (source.observations !== undefined) words.push("--observations", source.observations);
  return words.map(shellWord).join(" ");
}

/** The fresh traces of a batch, their coverage, and how long providing them took. */
interface FreshTraces {
  readonly fresh: string[];
  readonly coverage: { replayed: Record<string, number> };
  readonly generateMs: number;
}

/**
 * Runs `quint run --mbt` into `dir`, returning the generated files and their
 * coverage along with generation metrics. Fails on a Quint error or, if
 * required, an unreached observation.
 */
async function generate(
  config: Config,
  corpus: Corpus,
  seed: string,
  dir: string,
  measure: boolean,
  log: Log,
): Promise<FreshTraces> {
  const requested = String(corpus.traces);
  const args = ["run", corpus.spec, ...corpus.args];
  if (!corpus.args.some((arg) => MAX_SAMPLES.test(arg))) args.push("--max-samples", requested);
  args.push("--mbt", "--seed", seed, "--n-traces", requested, "--out-itf", join(dir, "trace_{seq}.itf.json"));
  const quint = quintCommand(config.quint, args);
  const started = measure ? performance.now() : 0;
  const { code, output } = await capture(...quint);
  const generateMs = measure ? performance.now() - started : 0;
  if (code !== 0) throw new CheckFailure(`quint run failed for ${corpus.name} with seed ${seed} (exit ${code}):\n${output}`);
  const lines = output.split("\n");
  for (const line of lines) if (QUINT_REPORT.test(line)) log(line);
  if (corpus.requireObservations) checkObservations(corpus, corpus.requireObservations, lines, `with seed ${seed}`);
  const fresh = await itfFiles(dir);
  return { fresh, coverage: await writeCoverage(dir, fresh, log), generateMs };
}

/**
 * Checks a supplied batch of ITF files and returns their names, before anything
 * runs or is created. Quint is not run: with `requireObservations`, the counts
 * come from the output of the `quint run` that wrote the batch.
 */
async function inspectSupplied(corpus: Corpus, source: Source & { kind: "itf" }, log: Log): Promise<string[]> {
  const [dir, regressions] = await Promise.all([source.dir, corpus.regressions].map((p) => realpath(p).catch(() => p)));
  if (dir === regressions) {
    throw new UsageError(`--itf ${source.dir} is the corpus's regressions directory, where failures are saved; pass a batch directory`);
  }
  const fresh = await itfFiles(source.dir);
  if (fresh.length === 0) throw new UsageError(`no *.itf.json files in ${source.dir}`);
  const clash = fresh.find((f) => f.startsWith(REGRESSION_PREFIX));
  if (clash) throw new UsageError(`${join(source.dir, clash)}: fresh trace names may not start with ${REGRESSION_PREFIX}`);
  // Coverage, rechecking and step removal read the action each state records, which
  // only `quint run --mbt` writes; `quint test` traces lack it.
  for (const file of fresh) {
    let doc: unknown;
    try {
      doc = JSON.parse(await readFile(join(source.dir, file), "utf8"));
    } catch (e) {
      throw new UsageError(`${join(source.dir, file)}: not ITF JSON (${(e as Error).message})`);
    }
    const states = doc !== null && typeof doc === "object" && "states" in doc ? doc.states : undefined;
    const mbt = Array.isArray(states) && states.length > 0 &&
      states.every((s) => s !== null && typeof s === "object" && "mbt::actionTaken" in s);
    if (!mbt) {
      throw new UsageError(
        `${join(source.dir, file)}: states lack mbt::actionTaken; --itf takes traces written by quint run --mbt, not quint test`,
      );
    }
  }
  let lines: string[] | undefined;
  if (source.observations !== undefined) {
    let text: string;
    try {
      text = await readFile(source.observations, "utf8");
    } catch {
      throw new UsageError(`cannot read ${source.observations}`);
    }
    lines = text.split("\n");
    for (const line of lines) if (QUINT_REPORT.test(line)) log(line);
  }
  const required = corpus.requireObservations;
  if (required) {
    if (lines === undefined) {
      throw new UsageError(
        `${corpus.name}: requireObservations needs Quint's counts from when ${source.dir} was generated; ` +
          `pass --observations <file> with the output of that quint run`,
      );
    }
    checkObservations(corpus, required, lines, `in ${source.observations}`);
  }
  return fresh;
}

/** Copies an inspected batch into `dir`, leaving the originals alone, and reports its coverage. */
async function copySupplied(source: Source & { kind: "itf" }, fresh: string[], dir: string, measure: boolean, log: Log): Promise<FreshTraces> {
  const started = measure ? performance.now() : 0;
  for (const file of fresh) await copyFile(join(source.dir, file), join(dir, file));
  const coverage = await writeCoverage(dir, fresh, log);
  return { fresh, coverage, generateMs: measure ? performance.now() - started : 0 };
}

/** Fails when Quint's run output reports an observation reached by too few traces. */
function checkObservations(corpus: Corpus, required: ObservationRequirement, lines: readonly string[], where: string): void {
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
    throw new CheckFailure(
      `${corpus.name}: ${where}, Quint observed ${short.join("; ")}\n` +
        `The share is the user's decision. If you are a coding agent, report the measured share to the user ` +
        `and leave requireObservations as it is (quint-mbt-kit docs show observations).`,
    );
  }
}

/** Reports and records how many fresh traces reached each coverage unit. */
async function writeCoverage(dir: string, fresh: readonly string[], log: Log): Promise<{ replayed: Record<string, number> }> {
  const counts = await coverageCounts(dir, fresh);
  log(report(counts));
  const coverage = { replayed: Object.fromEntries(counts) };
  await writeFile(join(dir, COVERAGE_FILE), JSON.stringify(coverage, null, 2));
  return coverage;
}

const COVERAGE_FILE = "coverage.json";

async function coverageCounts(dir: string, files: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const file of files) {
    const trace = JSON.parse(await readFile(join(dir, file), "utf8")) as ItfTrace;
    for (const unit of unitsOf(trace)) counts.set(unit, (counts.get(unit) ?? 0) + 1);
  }
  return counts;
}

/** Prints the coverage of the traces already in `dir`. */
export async function coverageOf(dir: string, log: Log): Promise<void> {
  const files = await itfFiles(dir);
  if (files.length === 0) throw new UsageError(`no *.itf.json files in ${dir}`);
  log(`${files.length} traces`);
  log(report(await coverageCounts(dir, files)));
}

async function itfFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => []);
  return names.filter((n) => n.endsWith(".itf.json")).sort();
}

/** Writes `contents` via an exclusive same-directory temporary file, then renames it onto `target`. */
async function writeAtomically(target: string, contents: string): Promise<void> {
  const existing = await stat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const mode = existing?.isFile() ? existing.mode & 0o777 : 0o666;
  const temporary = join(dirname(target), `.${randomUUID()}`);
  const handle = await open(temporary, "wx", mode);
  try {
    try {
      if (existing?.isFile()) await handle.chmod(mode);
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function regressionContents(
  config: Config,
  corpus: Corpus,
  seed: string | undefined,
  file: string,
  doc: Record<string, unknown>,
): string {
  const meta = Object.fromEntries(
    Object.entries((doc["#meta"] ?? {}) as Record<string, unknown>).filter(([k]) => !VOLATILE_META.includes(k)),
  );
  meta["quint-mbt-kit"] = { quint: config.quint, spec: corpus.specPath, ...(seed === undefined ? {} : { seed }), trace: file };
  return `${JSON.stringify({ ...doc, "#meta": meta }, null, 2)}\n`;
}

/**
 * Picks where a failed fresh trace is saved: `<seed>_<file>`, or `<file>` when the
 * seed is unknown. A supplied batch may reuse names (trace_0, ...) across runs,
 * so a numeric suffix is added rather than overwrite another saved trace.
 */
async function regressionTarget(corpus: Corpus, seed: string | undefined, file: string): Promise<string> {
  await mkdir(corpus.regressions, { recursive: true });
  const stem = seed === undefined ? file : `${seed}_${file}`;
  const taken = new Set(await itfFiles(corpus.regressions));
  let name = stem;
  for (let i = 2; taken.has(name); i++) name = stem.replace(/\.itf\.json$/, `_${i}.itf.json`);
  return join(corpus.regressions, name);
}

/** The test command and the environment every invocation of it gets. */
interface Replay {
  readonly program: string;
  readonly args: readonly string[];
  /** The seed the fresh traces were generated with, when known. */
  readonly seed: string | undefined;
}

const FAILED_LIST = "failed.txt";
const FAILURES_FILE = "failures.jsonl";
const COMPLETED_FILE = "completed.txt";
/** Set only for a batch that opted into receipt checking. Never inherited. */
const COMPLETED_ENV = "QUINT_MBT_KIT_COMPLETED";

type CompletionReport =
  | { readonly status: "unverified" }
  | { readonly status: "verified" }
  | { readonly status: "not-checked" }
  | {
      readonly status: "incomplete";
      readonly missing: readonly string[];
      readonly duplicates: readonly string[];
      readonly unexpected: readonly string[];
      readonly error?: string;
    };

type ReceiptVerdict = Extract<CompletionReport, { readonly status: "verified" | "incomplete" }>;

/**
 * Receipt lines are exact basenames separated by LF or CRLF.
 * Empty lines are ignored. Names are not trimmed. Each supplied name must occur once, in any order.
 * A repeated unexpected name is both a duplicate and unexpected.
 */
function classifyReceipt(text: string, supplied: readonly string[]): ReceiptVerdict {
  const expected = new Set(supplied);
  const counts = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const missing = supplied.filter((name) => !counts.has(name));
  const duplicates: string[] = [];
  const unexpected: string[] = [];
  for (const [name, count] of counts) {
    if (count > 1) duplicates.push(name);
    if (!expected.has(name)) unexpected.push(name);
  }
  if (missing.length === 0 && duplicates.length === 0 && unexpected.length === 0) {
    return { status: "verified" };
  }
  return { status: "incomplete", missing, duplicates, unexpected };
}

/** Absent or empty is incomplete when any trace was supplied. Any other read error is incomplete too. */
async function completionReceipt(file: string, supplied: readonly string[]): Promise<ReceiptVerdict> {
  try {
    return classifyReceipt(await readFile(file, "utf8"), supplied);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return supplied.length === 0
        ? { status: "verified" }
        : { status: "incomplete", missing: supplied, duplicates: [], unexpected: [] };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: "incomplete", missing: supplied, duplicates: [], unexpected: [], error: message };
  }
}

function logIncompleteReceipt(log: Log, receipt: Extract<CompletionReport, { status: "incomplete" }>): void {
  const parts: string[] = [];
  if (receipt.missing.length > 0) parts.push(`missing ${receipt.missing.join(", ")}`);
  if (receipt.duplicates.length > 0) parts.push(`duplicates ${receipt.duplicates.join(", ")}`);
  if (receipt.unexpected.length > 0) parts.push(`unexpected ${receipt.unexpected.join(", ")}`);
  if (receipt.error !== undefined) parts.push(receipt.error);
  log(`incomplete completion receipt: ${parts.join("; ")}`);
}

function replayEnv(replay: Replay, dir: string, completed?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform === "win32") {
    for (const key in env) {
      if (key.toUpperCase() === COMPLETED_ENV) delete env[key];
    }
  } else {
    delete env[COMPLETED_ENV];
  }
  env.QUINT_MBT_KIT_TRACES = dir;
  env.QUINT_MBT_KIT_FAILED = join(dir, FAILED_LIST);
  env.QUINT_MBT_KIT_FAILURES = join(dir, FAILURES_FILE);
  if (replay.seed === undefined) delete env.QUINT_MBT_KIT_SEED;
  else env.QUINT_MBT_KIT_SEED = replay.seed;
  if (completed !== undefined) env[COMPLETED_ENV] = completed;
  return env;
}

interface Comparison {
  readonly check: string;
  readonly step: number | undefined;
}

interface ParsedFailures {
  /** First valid comparison for each exact basename, in file order, before the first malformed line. */
  readonly records: ReadonlyMap<string, Comparison>;
  /** 1-based line that ended the channel; that line and everything after it are not evidence. */
  readonly malformedLine: number | undefined;
}

function parseFailureRecord(line: string): { trace: string; check: string; step: number | undefined } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const trace = record.trace;
  const check = record.check;
  if (typeof trace !== "string" || trace === "" || trace === "." || trace === ".." || basename(trace) !== trace) {
    return undefined;
  }
  if (typeof check !== "string" || check.trim() === "") return undefined;
  if (!("step" in record) || record.step === undefined) return { trace, check, step: undefined };
  if (typeof record.step !== "number" || !Number.isInteger(record.step) || record.step < 0) return undefined;
  return { trace, check, step: record.step };
}

function parseFailures(text: string): ParsedFailures {
  const records = new Map<string, Comparison>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const parsed = parseFailureRecord(line);
    if (!parsed) return { records, malformedLine: i + 1 };
    if (!records.has(parsed.trace)) records.set(parsed.trace, { check: parsed.check, step: parsed.step });
  }
  return { records, malformedLine: undefined };
}

async function readFailures(dir: string): Promise<ParsedFailures> {
  const text = await readFile(join(dir, FAILURES_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  return parseFailures(text);
}

type ObservedFailure =
  | { readonly kind: "check"; readonly check: string }
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" };

async function observedFailure(dir: string, file: string): Promise<ObservedFailure> {
  const parsed = await readFailures(dir);
  const comparison = parsed.records.get(file);
  if (comparison) return { kind: "check", check: comparison.check };
  if (parsed.malformedLine !== undefined) return { kind: "malformed" };
  return { kind: "missing" };
}

const argsFor = (replay: Replay, dir: string) => replay.args.map((a) => a.replaceAll("{dir}", dir));

/** How many extra replays removing steps may spend, on top of the prefix searches. */
const REMOVAL_REPLAYS = 30;

/** Maximum singleton probes when the batch reports no actionable trace names. */
const FALLBACK_PROBES = 10;

type TraceState = Record<string, unknown>;

/** Lines of the test's output shown in the log for a saved trace; the report holds all of it. */
const OUTPUT_TAIL = 40;

/** One line per state: the action taken, then the `nondet` values Quint recorded with it. */
function stepsOf(states: readonly TraceState[]): string[] {
  return states.map((state) => {
    const picks = Object.entries((state["mbt::nondetPicks"] ?? {}) as Record<string, { tag?: string; value?: unknown }>)
      .filter(([, v]) => v.tag === "Some")
      .map(([name, v]) => `${name}=${itfText(v.value)}`);
    return [String(state["mbt::actionTaken"]), ...picks].join(" ");
  });
}

function itfText(v: unknown): string {
  if (v !== null && typeof v === "object" && "#bigint" in v) return String(v["#bigint"]);
  return JSON.stringify(v);
}

/** Replays one trace, edited or not, as the only trace in a scratch directory. */
interface AloneReplay {
  exitCode(states: readonly TraceState[]): Promise<number | null>;
  fails(states: readonly TraceState[]): Promise<boolean>;
  /** Comparison misses recorded by `fails` since the last call. */
  takeMisses(): readonly ReplayMiss[];
  readonly replays: number;
  /** The test's output from the last replay `fails` counted as a failure. */
  readonly lastFailure: string;
}

type ReplayMiss =
  | { readonly kind: "signal" }
  | { readonly kind: "zero" }
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | { readonly kind: "check"; readonly check: string };

function missDetail(miss: ReplayMiss): string {
  switch (miss.kind) {
    case "signal":
      return "signal";
    case "zero":
      return "exit 0";
    case "missing":
      return "no comparison record";
    case "malformed":
      return "malformed comparison record";
    case "check":
      return `check ${miss.check}`;
  }
}

interface ReplayExpectation {
  readonly exitCode?: number;
  readonly check?: string;
}

function aloneReplay(
  replay: Replay,
  file: string,
  doc: Record<string, unknown>,
  expected: ReplayExpectation = {},
): AloneReplay {
  let replays = 0;
  let lastFailure = "";
  const misses: ReplayMiss[] = [];
  const expectedCheck = expected.check;
  async function runOnce(
    states: readonly TraceState[],
  ): Promise<{ code: number | null; output: string; failure: ObservedFailure | undefined }> {
    replays++;
    const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-alone-"));
    try {
      await writeFile(join(dir, file), JSON.stringify({ ...doc, states }));
      const { code, output } = await runCaptured(replay.program, argsFor(replay, dir), replayEnv(replay, dir));
      const failure = expectedCheck === undefined ? undefined : await observedFailure(dir, file);
      return { code, output, failure };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  /** Whether one replay reproduces the expected failure. */
  function reproduces(code: number | null, failure: ObservedFailure | undefined): boolean {
    if (expectedCheck !== undefined) {
      if (code === null) {
        misses.push({ kind: "signal" });
        return false;
      }
      if (code === 0) {
        misses.push({ kind: "zero" });
        return false;
      }
      if (failure !== undefined && failure.kind === "check" && failure.check === expectedCheck) return true;
      if (failure !== undefined && failure.kind === "check") misses.push({ kind: "check", check: failure.check });
      else if (failure?.kind === "malformed") misses.push({ kind: "malformed" });
      else misses.push({ kind: "missing" });
      return false;
    }
    // A signal has no exit code. Filename-only reports still treat that as a failure;
    // fallback requires the exact batch code, which a signal never equals.
    return expected.exitCode === undefined ? code !== 0 : code === expected.exitCode;
  }
  return {
    get replays() {
      return replays;
    },
    get lastFailure() {
      return lastFailure;
    },
    async exitCode(states) {
      return (await runOnce(states)).code;
    },
    takeMisses() {
      return misses.splice(0);
    },
    async fails(states) {
      const { code, output, failure } = await runOnce(states);
      const failed = reproduces(code, failure);
      if (failed) lastFailure = output;
      return failed;
    },
  };
}

interface TraceReplay {
  readonly file: string;
  readonly doc: ItfTrace & Record<string, unknown>;
  readonly alone: AloneReplay;
  readonly expectedExitCode: number | undefined;
  readonly expectedCheck: string | undefined;
}

async function traceReplay(
  replay: Replay,
  dir: string,
  file: string,
  expected?: ReplayExpectation,
): Promise<TraceReplay> {
  const doc = JSON.parse(await readFile(join(dir, file), "utf8")) as TraceReplay["doc"];
  return {
    file,
    doc,
    alone: aloneReplay(replay, file, doc, expected ?? {}),
    expectedExitCode: expected?.exitCode,
    expectedCheck: expected?.check,
  };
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
      if (examined === regressions.length) fresh.sort(compareTraceNames);
      const file = examined < regressions.length
        ? REGRESSION_PREFIX + regressions[examined]!
        : fresh[examined - regressions.length]!;
      const trace = await traceReplay(replay, dir, file, { exitCode: batchExitCode });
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
 * - cut it after its first failing step. For a filename-only report every prefix
 *   reaching that step should also fail, so binary search finds it in about
 *   log2(steps) replays. For a structured comparison or fallback the same
 *   failure can come and go, so try prefixes from shortest to longest.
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
  const { file, doc: { states: original }, alone, expectedExitCode, expectedCheck } = trace;
  const cutAfterFirstFailure = async (states: readonly TraceState[]): Promise<readonly TraceState[]> => {
    if (expectedExitCode !== undefined || expectedCheck !== undefined) {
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
        `delete each one, or reproduce its scenario with the current model and save that instead. ` +
        `If you are a coding agent, ask the user which, before changing any regression trace (quint-mbt-kit docs show regressions).`,
    );
  }
  const valid = [...verdicts.values()].filter((v) => v.kind === "valid").length;
  if (files.length > 0) log(`${valid} of ${files.length} regression traces still fit the model`);
}

/** Confirms the original failure for a trace explicitly named by the driver. */
async function confirmReported(trace: TraceReplay, n: number, log: Log): Promise<boolean> {
  const { file, doc, alone, expectedCheck } = trace;
  alone.takeMisses();
  const failed = await failures(alone, doc.states, n);
  const misses = alone.takeMisses();
  if (failed === n) return true;
  if (expectedCheck === undefined || (failed === 0 && misses.every((miss) => miss.kind === "zero"))) {
    if (failed === 0) {
      log(
        `${file} passed all ${n} replays on its own, so it is not saved: it fails only together with ` +
          `other traces; look for state the driver keeps from one trace to the next`,
      );
    } else {
      log(
        `${file} is flaky: replayed on its own it failed ${failed} of ${n} times, so it is not saved; ` +
          `look for nondeterminism (time, threads, randomness, I/O) in the driver or the code`,
      );
    }
    return false;
  }
  if (failed === 0) {
    log(
      `${file} did not reproduce check ${expectedCheck} (0 of ${n}: ${misses.map(missDetail).join(", ")}), so it is not saved`,
    );
    return false;
  }
  log(
    `${file} is flaky: replayed on its own it reproduced check ${expectedCheck} ${failed} of ${n} times` +
      ` (${misses.map(missDetail).join(", ")}), so it is not saved; ` +
      `look for nondeterminism (time, threads, randomness, I/O) in the driver or the code`,
  );
  return false;
}

/**
 * Shrinks a confirmed original. Returns the shorter states only when that
 * candidate passes every final reproduction check; otherwise the already saved
 * original stays in place.
 */
async function shrinkConfirmed(
  config: Config,
  corpus: Corpus,
  trace: TraceReplay,
  log: Log,
): Promise<readonly TraceState[] | undefined> {
  const { file, doc, alone, expectedExitCode, expectedCheck } = trace;
  const n = corpus.reproduce;
  const original = doc.states;
  const shrunk = await shrink(config, corpus, trace, log);
  if (shrunk.length === original.length) return undefined;
  alone.takeMisses();
  const again = await failures(alone, shrunk, n);
  if (again < n) {
    if (expectedCheck !== undefined) {
      const misses = alone.takeMisses();
      const detail = misses.length > 0 ? ` (${misses.map(missDetail).join(", ")})` : "";
      log(
        `the shrunk ${file} reproduced check ${expectedCheck} in ${again} of ${n} replays${detail}, ` +
          `so the saved original remains`,
      );
    } else {
      const result = expectedExitCode === undefined
        ? `failed ${again} of ${n} replays`
        : `matched batch exit ${expectedExitCode} in ${again} of ${n} replays`;
      log(`the shrunk ${file} ${result}, so the whole trace is saved instead`);
    }
    return undefined;
  }
  return shrunk;
}

interface NamedFailures {
  readonly fresh: readonly string[];
  readonly regressionFailed: boolean;
  readonly checks: ReadonlyMap<string, Comparison>;
  /** The structured batch stopped at a malformed line, so neither report is actionable. */
  readonly unresolved: boolean;
}

/** Names from either report. A comparison ID is kept only for a trace the batch actually supplied. */
async function reportedFailures(
  dir: string,
  fresh: readonly string[],
  regressions: readonly string[],
  log: Log,
): Promise<NamedFailures> {
  const reported = await readFile(join(dir, FAILED_LIST), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const names = new Set(reported.split("\n").map((l) => basename(l.trim())).filter((l) => l !== ""));
  const failures = await readFailures(dir);
  if (failures.malformedLine !== undefined) {
    log(
      `fallback unresolved: malformed $QUINT_MBT_KIT_FAILURES from line ${failures.malformedLine}; ` +
        `isolation, shrinking, and saving were skipped`,
    );
    return { fresh: [], regressionFailed: false, checks: new Map(), unresolved: true };
  }
  if (names.size === 0 && failures.records.size === 0) {
    return { fresh: [], regressionFailed: false, checks: new Map(), unresolved: false };
  }

  const batchNames = new Set(fresh);
  for (const file of regressions) batchNames.add(REGRESSION_PREFIX + file);
  const freshFailed = new Set<string>();
  const seenRegressions = new Set<string>();
  let regressionFailed = false;
  const checks = new Map<string, Comparison>();
  const accept = (name: string, channel: "FAILED" | "FAILURES"): boolean => {
    const supplied = batchNames.has(name);
    if (!supplied) {
      log(`ignored unknown trace in $QUINT_MBT_KIT_${channel}: ${name}`);
      return false;
    }
    if (name.startsWith(REGRESSION_PREFIX)) {
      regressionFailed = true;
      if (!seenRegressions.has(name)) {
        seenRegressions.add(name);
        log(`regression trace still fails: ${name.slice(REGRESSION_PREFIX.length)}`);
      }
    } else freshFailed.add(name);
    return true;
  };

  for (const name of names) accept(name, "FAILED");
  for (const [name, comparison] of failures.records) {
    if (!accept(name, "FAILURES")) continue;
    checks.set(name, comparison);
  }
  return { fresh: [...freshFailed].sort(compareTraceNames), regressionFailed, checks, unresolved: false };
}

/**
 * Provides traces, then runs `command` with `{dir}` in its arguments replaced by
 * the trace directory. Resolves to the command's exit code, or 1 on a signal.
 * With `requireCompletion`, a zero exit whose receipt does not list each supplied
 * basename once resolves to 1 and keeps the trace directory.
 */
export async function run(
  config: Config,
  corpus: Corpus,
  command: readonly string[],
  options: {
    readonly source: Source;
    readonly shrink: boolean;
    readonly reportFile: string | undefined;
    readonly requireCompletion: boolean;
  },
  log: Log,
): Promise<number> {
  const [program, ...args] = command;
  const { source, reportFile, requireCompletion } = options;
  const { seed } = source;
  const measure = reportFile !== undefined;
  if (program === undefined) throw new UsageError("run needs a command after --");
  if (seed !== undefined && !SEED.test(seed)) throw new UsageError(`seed must be a decimal or 0x-prefixed hex number, got ${seed}`);
  const replay: Replay = { program, args, seed };

  const regressions = await itfFiles(corpus.regressions);
  const batchStarted = measure ? performance.now() : 0;
  if (source.kind === "itf") {
    log(`${corpus.name}: traces from ${source.dir}, ${seed === undefined ? "generating seed not given" : `seed ${seed}`}`);
  }
  const supplied = source.kind === "itf" ? await inspectSupplied(corpus, source, log) : [];
  await checkRegressions(config, corpus, regressions, log);
  const dir = await mkdtemp(join(tmpdir(), "quint-mbt-kit-"));
  let taken: FreshTraces;
  if (source.kind === "generate") {
    log(`${corpus.name}: seed ${source.seed}${source.fixedSeed ? " (the corpus's fixed seed; pass --seed to explore others)" : ""}`);
    taken = await generate(config, corpus, source.seed, dir, measure, log);
  } else {
    taken = await copySupplied(source, supplied, dir, measure, log);
  }
  const { fresh, coverage, generateMs } = taken;
  for (const file of regressions) await copyFile(join(corpus.regressions, file), join(dir, REGRESSION_PREFIX + file));
  log(`${fresh.length} fresh and ${regressions.length} regression traces in ${dir}`);

  const replayArgs = argsFor(replay, dir);
  // The receipt path is inside the fresh temp dir, so the name is new and not created here.
  const env = replayEnv(replay, dir, requireCompletion ? join(dir, COMPLETED_FILE) : undefined);
  const replayStarted = measure ? performance.now() : 0;
  const code = await runExitCode(program, replayArgs, env);
  const replayEnded = measure ? performance.now() : 0;

  // Supplied names and the receipt are touched only after an opted-in zero exit.
  let completion: CompletionReport;
  let exitCode: number;
  if (code !== 0) {
    completion = { status: "not-checked" };
    exitCode = code ?? 1;
  } else if (!requireCompletion) {
    completion = { status: "unverified" };
    exitCode = 0;
  } else {
    const supplied = [...fresh, ...regressions.map((file) => REGRESSION_PREFIX + file)];
    const receipt = await completionReceipt(join(dir, COMPLETED_FILE), supplied);
    completion = receipt;
    if (receipt.status === "verified") exitCode = 0;
    else {
      logIncompleteReceipt(log, receipt);
      exitCode = 1;
    }
  }

  const reportBody = {
    version: 3,
    corpus: corpus.name,
    quint: config.quint,
    seed: seed ?? null,
    source,
    requested: { traces: corpus.traces },
    counts: { generated: fresh.length, supplied: fresh.length + regressions.length, regressions: regressions.length },
    coverage,
    timingMs: { generate: generateMs, replay: replayEnded - replayStarted, batch: replayEnded - batchStarted },
    replayExitCode: code,
    completion,
  };
  try {
    if (reportFile !== undefined) await writeFile(reportFile, JSON.stringify(reportBody, null, 2) + "\n");
  } catch (error) {
    // A report error must not hide a driver failure or an incomplete receipt. Successful batches still clean up, then surface the write error.
    if (exitCode === 0) throw error;
    log(`could not write run report ${reportFile}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (exitCode === 0) await rm(dir, { recursive: true, force: true });
  }
  if (exitCode === 0) return 0;
  if (code === 0) {
    log(`traces kept in ${dir}; rerun with ${rerunHint(source)}`);
    return 1;
  }

  try {
    const report = await reportedFailures(dir, fresh, regressions, log);
    if (!report.unresolved) {
      // One failing run usually shows one bug in many traces; keep the earliest fresh one.
      const first = report.fresh[0];
      if (report.regressionFailed) {
        if (first) {
          log(
            `${report.fresh.length} fresh traces failed too; none saved, since a committed regression trace already fails`,
          );
        }
      } else {
        let trace: TraceReplay | undefined;
        if (first) {
          const comparison = report.checks.get(first);
          const where = comparison?.step === undefined ? "" : ` at step ${comparison.step}`;
          const selected = comparison === undefined ? "" : `; ${first} failed check ${comparison.check}${where}`;
          log(`${report.fresh.length} fresh traces failed${selected}`);
          const reportedTrace = await traceReplay(
            replay,
            dir,
            first,
            comparison === undefined ? undefined : { check: comparison.check },
          );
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
            const target = await regressionTarget(corpus, seed, trace.file);
            await writeAtomically(target, regressionContents(config, corpus, seed, trace.file, trace.doc));
            log(`saved ${target}`);
            let saved = { states: trace.doc.states, testOutput: trace.alone.lastFailure };
            if (options.shrink) {
              try {
                const shorter = await shrinkConfirmed(config, corpus, trace, log);
                if (shorter) {
                  await writeAtomically(target, regressionContents(config, corpus, seed, trace.file, { ...trace.doc, states: shorter }));
                  log(`replaced ${target} with the shorter trace`);
                  saved = { states: shorter, testOutput: trace.alone.lastFailure };
                }
              } catch (error) {
                log(
                  `shrinking ${trace.file} failed: ${error instanceof Error ? error.message : String(error)}; ` +
                    `the saved original remains`,
                );
              }
            }
            const actions = stepsOf(saved.states);
            log(`its steps:\n${actions.map((a, i) => `  ${i}. ${a}`).join("\n")}`);
            const lines = saved.testOutput.trimEnd().split("\n");
            const shown = lines.slice(-OUTPUT_TAIL);
            const cut = lines.length > shown.length ? ` (last ${OUTPUT_TAIL} lines)` : "";
            log(`the test's output replaying it alone${cut}:\n${shown.map((l) => `  | ${l}`).join("\n")}`);
            log(
              `commit the saved trace if this is a bug in the code; delete it if the model or the driver is wrong. ` +
                `If you are a coding agent, show the user the steps and output above and let them decide.`,
            );
            if (reportFile !== undefined) {
              const savedReport = {
                path: target,
                trace: trace.file,
                originalSteps: trace.doc.states.length - 1,
                steps: saved.states.length - 1,
                actions,
                testOutput: saved.testOutput,
              };
              await writeFile(reportFile, JSON.stringify({ ...reportBody, saved: savedReport }, null, 2) + "\n").catch((error: Error) =>
                log(`could not write run report ${reportFile}: ${error.message}`)
              );
            }
          }
        }
      }
    }
  } catch (error) {
    log(`post-failure diagnostics failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  log(`traces kept in ${dir}; rerun with ${rerunHint(source)}`);
  return code ?? 1;
}
