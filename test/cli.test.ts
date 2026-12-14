// Runs the CLI against the real pinned Quint (fetched by npx on first use, which
// needs network access) on a small counter specification. The
// replay test is a stand-in script whose verdict each test chooses.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// `toggle` only flips a flag that no verdict looks at, so shrinking should drop it.
const SPEC = (observation: string, add = "all { n < 6, n' = n + k, flag' = flag }") => `module counter {
  var n: int
  var flag: bool
  action init = all { n' = 0, flag' = false }
  action add(k: int): bool = ${add}
  action toggle = all { n' = n, flag' = not(flag) }
  action step = { nondet k = Set(1, 2).oneOf() any { add(k), toggle } }
  val small = n <= 7
  observation reached = ${observation}
}
`;

// Stand-in replay test. argv: <verdict> <report file>
//   pass     : exit 0
//   pass-with-coverage : exit 0 and record coverage.json before cleanup
//   six      : traces that reach n == 6 fail, are listed in $QUINT_MBT_KIT_FAILED, and fail the run
//   together : like six, but only when it is given more than one trace
//   flaky    : like six, but only on every other invocation
//   silent-six : like six, but does not report failed filenames
//   startup    : exit 7 regardless of which traces are present
//   blank      : write a blank report and fail only on the batch
//   invalid    : report nonexistent trace names and fail only on the batch
//   different  : fail the batch and its first listed trace with different nonzero codes
//   fallback-candidate : fail the batch, the first trace once, and the second trace consistently
//   fallback-prefix    : fail the batch and the first trace, with a different exit for longer proper prefixes
//   signal-batch     : terminate the batch with SIGTERM; the first sorted trace exits 1 alone
//   signal-singleton : exit 1 on the batch; terminate the first sorted trace with SIGTERM alone
// Each invocation appends one JSONL row with the trace directory, file names, and state counts.
const REPLAY = `import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
const [verdict, report] = process.argv.slice(2);
const dir = process.env.QUINT_MBT_KIT_TRACES;
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".itf.json"));
const coverage = verdict === "pass-with-coverage" ? JSON.parse(fs.readFileSync(dir + "/coverage.json", "utf8")) : undefined;
const invocation = (fs.existsSync(report + ".n") ? Number(fs.readFileSync(report + ".n", "utf8")) : 0) + 1;
fs.writeFileSync(report + ".n", String(invocation));
const reachesSix = (f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8")).states.some((s) => s.n["#bigint"] === "6");
const nl = String.fromCharCode(10);
const statesOf = (d, f) => JSON.parse(fs.readFileSync(d + "/" + f, "utf8")).states;
const completed = process.env.QUINT_MBT_KIT_COMPLETED;
const logged = { dir, files, lengths: files.map((f) => statesOf(dir, f).length), seed: process.env.QUINT_MBT_KIT_SEED, coverage, completed };
fs.appendFileSync(report, JSON.stringify(logged) + nl);
const CHECK = "commit-delivery.applied";
const OTHER = "queue-order";
const traceNumber = (name) => Number(name.slice("trace_".length).split(".")[0]);
const selected = () => files.slice().sort((a, b) => traceNumber(a) - traceNumber(b))[0];
const batchCall = () => JSON.parse(fs.readFileSync(report, "utf8").split(nl, 1)[0]);
const originalOf = (file) => statesOf(batchCall().dir, file);
function writeCheck(trace, check, step) {
  const record = step === undefined ? { trace, check } : { trace, check, step };
  fs.appendFileSync(process.env.QUINT_MBT_KIT_FAILURES, JSON.stringify(record) + nl);
  fs.appendFileSync(report + ".checks", JSON.stringify({ invocation, record }) + nl);
}
function nameFailed(file) {
  fs.appendFileSync(process.env.QUINT_MBT_KIT_FAILED, file + nl);
}
if (verdict === "calibrate") {
  const actual = process.env.QUINT_MBT_KIT_ACTUAL;
  const trace = files[0];
  const states = statesOf(dir, trace);
  let pending = false;
  let delivered = false;
  try {
    for (let step = 0; step < states.length; step++) {
      const state = states[step];
      if (state.action === "Enqueue") {
        if (actual === "crash") throw new Error("queue assertion failed");
        pending = true;
      } else if (state.action === "Commit") {
        if (actual !== "not-applied") delivered = pending;
      }
      if (delivered !== state.applied) {
        writeCheck(trace, CHECK, step);
        process.exit(1);
      }
    }
  } catch (error) {
    console.error(error);
    nameFailed(trace);
    process.exit(1);
  }
  process.exit(0);
}
if (verdict === "hold-shrink") {
  const file = files.length > 1 ? selected() : files[0];
  if (files.length > 1) {
    nameFailed(file);
    process.exit(1);
  }
  if (statesOf(dir, file).length < originalOf(file).length) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  process.exit(1);
}
if (verdict === "named-binary") {
  const file = files.length > 1 ? selected() : files[0];
  if (files.length > 1) {
    nameFailed(file);
    process.exit(1);
  }
  const [first] = batchCall().files.slice().sort((a, b) => traceNumber(a) - traceNumber(b));
  process.exit(file === first ? 1 : 0);
}
if (
  verdict === "decoy-json" || verdict === "decoy-empty" || verdict === "decoy-missing" ||
  verdict === "decoy-path" || verdict === "decoy-step" || verdict === "decoy-corrupt-first"
) {
  if (files.length > 1) {
    const file = selected();
    const failures = process.env.QUINT_MBT_KIT_FAILURES;
    if (verdict === "decoy-json") fs.appendFileSync(failures, "not-json" + nl);
    if (verdict === "decoy-empty") fs.appendFileSync(failures, JSON.stringify({ trace: file, check: "" }) + nl);
    if (verdict === "decoy-missing") fs.appendFileSync(failures, JSON.stringify({ check: CHECK, step: 1 }) + nl);
    if (verdict === "decoy-path") fs.appendFileSync(failures, JSON.stringify({ trace: "./" + file, check: CHECK, step: 1 }) + nl);
    if (verdict === "decoy-step") fs.appendFileSync(failures, JSON.stringify({ trace: file, check: CHECK, step: -1 }) + nl);
    if (verdict === "decoy-corrupt-first") {
      fs.appendFileSync(failures, "{" + nl);
      fs.appendFileSync(failures, JSON.stringify({ trace: file, check: CHECK, step: 1 }) + nl);
      nameFailed(file);
    }
    process.exit(8);
  }
  process.exit(0);
}
if (verdict === "decoy-other-basename") {
  const file = files.length > 1 ? selected() : files[0];
  if (files.length > 1) {
    writeCheck(file, CHECK, 1);
    process.exit(8);
  }
  writeCheck("not-" + file, CHECK, 1);
  process.exit(8);
}
if (
  verdict === "check-applied" || verdict === "check-nonmonotonic" || verdict === "check-wrong" ||
  verdict === "missing-shrink" || verdict === "missing-confirm" || verdict === "signal-check" ||
  verdict === "flaky-check" || verdict === "final-mismatch" || verdict === "shrink-error"
) {
  const file = files.length > 1 ? selected() : files[0];
  const states = statesOf(dir, file);
  const original = files.length > 1 ? states : originalOf(file);
  const full = states.length === original.length;
  const batch = files.length > 1;
  if (verdict === "flaky-check") {
    if (invocation % 2 === 1) {
      writeCheck(file, CHECK, 1);
      process.exit(1);
    }
    process.exit(0);
  }
  if (verdict === "signal-check") {
    if (batch) {
      writeCheck(file, CHECK, 1);
      nameFailed(file);
      process.exit(1);
    }
    writeCheck(file, CHECK, 1);
    process.kill(process.pid, "SIGTERM");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  if (verdict === "missing-confirm") {
    if (batch) {
      writeCheck(file, CHECK, states.length - 1);
      process.exit(1);
    }
    nameFailed(file);
    process.exit(1);
  }
  if (verdict === "shrink-error") {
    if (batch || full) {
      writeCheck(file, CHECK, states.length - 1);
      process.exit(1);
    }
    const path = process.env.QUINT_MBT_KIT_FAILURES;
    fs.rmSync(path, { force: true, recursive: true });
    fs.mkdirSync(path);
    process.exit(1);
  }
  if (verdict === "missing-shrink") {
    if (batch || full) {
      writeCheck(file, CHECK, states.length - 1);
      process.exit(1);
    }
    nameFailed(file);
    process.exit(1);
  }
  if (verdict === "check-wrong") {
    if (batch || full) {
      writeCheck(file, CHECK, states.length - 1);
      process.exit(1);
    }
    if (states.length === 2 && isDeepStrictEqual(states, original.slice(0, 2))) {
      writeCheck(file, CHECK, 1);
      process.exit(0);
    }
    nameFailed(file);
    writeCheck(file, OTHER, 1);
    process.exit(1);
  }
  if (verdict === "final-mismatch") {
    if (batch || full) {
      writeCheck(file, CHECK, states.length - 1);
      process.exit(1);
    }
    if (states.length === 2 && isDeepStrictEqual(states, original.slice(0, 2))) {
      const seen = report + ".short";
      const n = fs.existsSync(seen) ? Number(fs.readFileSync(seen, "utf8")) : 0;
      fs.writeFileSync(seen, String(n + 1));
      if (n < 2) {
        writeCheck(file, CHECK, 1);
        process.exit(1);
      }
      writeCheck(file, OTHER, 1);
      process.exit(1);
    }
    process.exit(0);
  }
  if (verdict === "check-nonmonotonic") {
    if (batch || full) {
      writeCheck(file, CHECK);
      process.exit(1);
    }
    if (states.length === 1) {
      writeCheck(file, OTHER, 0);
      process.exit(1);
    }
    if (states.length === 2 && isDeepStrictEqual(states, original.slice(0, 2))) {
      writeCheck(file, CHECK, 1);
      process.exit(1);
    }
    if (states.length === 3 && isDeepStrictEqual(states, original.slice(0, 3))) {
      writeCheck(file, CHECK, 2);
      process.exit(0);
    }
    writeCheck(file, OTHER, 1);
    process.exit(1);
  }
  if (verdict === "check-applied") {
    if (batch) {
      writeCheck(file, CHECK, states.length - 1);
      writeCheck(file, OTHER, 0);
      for (const f of files) {
        if (f !== file) {
          writeCheck(f, "only-" + traceNumber(f), 0);
        }
      }
      process.exit(1);
    }
    if (!full && !fs.existsSync(report + ".hard")) {
      const saved = "regressions/" + process.env.QUINT_MBT_KIT_SEED + "_" + file;
      fs.linkSync(saved, report + ".hard");
      if (process.platform !== "win32") {
        fs.chmodSync(saved, 0o600);
      }
    }
    if (states.length < 2) process.exit(0);
    writeCheck(file, CHECK, states.length - 1);
    process.exit(7);
  }
}
if (verdict === "seed-regression") {
  fs.mkdirSync("regressions", { recursive: true });
  fs.copyFileSync(dir + "/" + files[0], "regressions/saved.itf.json");
  process.exit(0);
}
if (verdict.startsWith("receipt-")) {
  const fresh = files.filter((f) => f.startsWith("trace_")).sort();
  const regressions = files.filter((f) => f.startsWith("regression_")).sort();
  if (verdict === "receipt-exit7" && files.length === 1) {
    process.exit(7);
  } else if (verdict === "receipt-reverse") {
    const crlf = String.fromCharCode(13) + nl;
    fs.appendFileSync(completed, fresh.concat(regressions).reverse().map((name) => name + crlf + crlf).join(""));
  } else if (verdict === "receipt-duplicate") {
    fs.appendFileSync(completed, [fresh[0], fresh[0]].concat(regressions).join(nl) + nl);
  } else if (verdict === "receipt-skip-regression") {
    fs.appendFileSync(completed, fresh.join(nl) + nl);
  } else if (verdict === "receipt-alias") {
    fs.appendFileSync(completed, ["./" + fresh[0]].concat(fresh.slice(1)).concat(regressions).join(nl) + nl);
  } else if (verdict === "receipt-empty") {
    fs.writeFileSync(completed, "");
  } else if (verdict === "receipt-absent" || verdict === "receipt-unreadable" || verdict === "receipt-exit7") {
    fs.rmSync(completed,{force:true});
    if (verdict !== "receipt-absent") fs.mkdirSync(completed);
    if (verdict === "receipt-exit7") process.exit(7);
  }
  process.exit(0);
}
if (verdict === "startup") process.exit(7);
if (verdict === "blank" || verdict === "invalid") {
  if (files.length === 1) process.exit(0);
  fs.writeFileSync(process.env.QUINT_MBT_KIT_FAILED, verdict === "blank" ? " \\n\\n" : "trace_99999.itf.json\\nregression_nonexistent.itf.json\\n");
  process.exit(8);
}
if (verdict === "different") {
  if (files.length > 1) process.exit(9);
  const batch = JSON.parse(fs.readFileSync(report, "utf8").split("\\n", 1)[0]);
  process.exit(files[0] === batch.files[0] ? 10 : 0);
}
if (verdict === "fallback-candidate" || verdict === "fallback-prefix") {
  if (files.length > 1) process.exit(7);
  const batch = JSON.parse(fs.readFileSync(report, "utf8").split("\\n", 1)[0]);
  const [first, second] = batch.files.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const [file] = files;
  if (verdict === "fallback-candidate") {
    process.exit(file === second || (file === first && invocation === 2) ? 7 : 0);
  }
  if (file !== first) process.exit(0);
  const original = JSON.parse(fs.readFileSync(batch.dir + "/" + file, "utf8")).states;
  const states = JSON.parse(fs.readFileSync(dir + "/" + file, "utf8")).states;
  if (states.length === 1) process.exit(0);
  if ((states.length === 2 && isDeepStrictEqual(states, original.slice(0, 2))) ||
      (states.length === original.length && isDeepStrictEqual(states, original))) process.exit(7);
  process.exit(8);
}
if (verdict === "signal-batch" || verdict === "signal-singleton") {
  const isBatch = files.length > 1;
  if (!isBatch) {
    const batch = JSON.parse(fs.readFileSync(report, "utf8").split("\\n", 1)[0]);
    if (files[0] !== batch.files.sort()[0]) process.exit(0);
  }
  if (isBatch === (verdict === "signal-batch")) process.kill(process.pid, "SIGTERM");
  else process.exit(1);
} else {
  const failing = verdict === "six" || verdict === "silent-six" || (verdict === "together" && files.length > 1) || (verdict === "flaky" && invocation % 2 === 1);
  const failed = failing ? files.filter(reachesSix) : [];
  if (verdict !== "silent-six") for (const f of failed) fs.appendFileSync(process.env.QUINT_MBT_KIT_FAILED, f + "\\n");
  for (const f of failed) console.error(f + " fails with " + statesOf(dir, f).length + " states");
  process.exit(failed.length > 0 ? (verdict === "silent-six" ? 7 : 1) : 0);
}
`;

function project(corpus: Record<string, unknown> = {}, observation = "n == 6"): string {
  const dir = mkdtempSync(join(tmpdir(), "quint-mbt-kit-test-"));
  writeFileSync(join(dir, "counter.qnt"), SPEC(observation));
  writeFileSync(join(dir, "replay.mjs"), REPLAY);
  const config = {
    quint: "0.35.0",
    corpora: {
      counter: {
        spec: "counter.qnt",
        args: ["--invariant", "small", "--max-samples", "20", "--max-steps", "8"],
        seed: "0x7",
        traces: 20,
        regressions: "regressions",
        ...corpus,
      },
    },
  };
  writeFileSync(join(dir, "quint-mbt-kit.json"), JSON.stringify(config));
  return dir;
}

function cli(dir: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, QUINT_MBT_KIT_COMPLETED: join(dir, "stale-parent-receipt") } });
  return { code: r.status, stderr: r.stderr };
}

function readCalls(report: string): {
  dir: string;
  files: string[];
  lengths: number[];
  seed: string;
  completed?: string;
  coverage?: { replayed: Record<string, number> };
}[] {
  if (!existsSync(report)) return [];
  const text = readFileSync(report, "utf8");
  const complete = text.endsWith("\n") ? text : text.slice(0, Math.max(0, text.lastIndexOf("\n") + 1));
  return complete.split("\n").flatMap((line) => {
    if (line === "") return [];
    try {
      return [JSON.parse(line) as {
        dir: string;
        files: string[];
        lengths: number[];
        seed: string;
        completed?: string;
        coverage?: { replayed: Record<string, number> };
      }];
    } catch {
      return [];
    }
  });
}

function replay(dir: string, verdict: string, ...runOptions: string[]) {
  const report = join(dir, `${verdict}.json`);
  for (const path of [report, `${report}.checks`, `${report}.short`]) rmSync(path, { force: true });
  const r = cli(dir, "run", "counter", ...runOptions, "--", process.execPath, "replay.mjs", verdict, report);
  const [batch, ...isolated] = readCalls(report);
  return { ...r, seen: batch, isolated };
}

function readRunReport(dir: string) {
  const data = JSON.parse(readFileSync(join(dir, "run-report.json"), "utf8"));
  const { generate, replay, batch } = data.timingMs;
  assert.deepEqual(data.timingMs, { generate, replay, batch });
  assert.ok([generate, replay, batch].every((ms) => Number.isFinite(ms) && ms >= 0));
  assert.ok(batch >= generate + replay);
  return data;
}

const orderedFresh = (files: string[]) => files.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));
const traceCounts = (dir: string, file: string): string[] =>
  JSON.parse(readFileSync(join(dir, file), "utf8")).states.map((s: { n: { "#bigint": string } }) => s.n["#bigint"]);

const regressions = (dir: string) =>
  existsSync(join(dir, "regressions")) ? readdirSync(join(dir, "regressions")).sort() : [];

test("a fresh trace the test reports as failed is saved and replayed by later runs with any seed", () => {
  const dir = project();
  const first = replay(dir, "six", "--report", "run-report.json");
  assert.equal(first.code, 1, first.stderr);
  const saved = regressions(dir);
  assert.equal(saved.length, 1, "one failing run keeps one trace");
  assert.match(saved[0]!, /^0x7_trace_\d+\.itf\.json$/);
  assert.match(first.stderr, /\d+ fresh traces failed/);
  const doc = JSON.parse(readFileSync(join(dir, "regressions", saved[0]!), "utf8"));
  assert.deepEqual(doc["#meta"]["quint-mbt-kit"], {
    quint: "0.35.0",
    spec: "counter.qnt",
    seed: "0x7",
    trace: saved[0]!.slice("0x7_".length),
  });
  assert.equal(doc["#meta"].timestamp, undefined);
  const counts = doc.states.map((s: { n: { "#bigint": string } }) => s.n["#bigint"]);
  assert.equal(counts.at(-1), "6", "the saved trace ends where the test first fails");
  assert.equal(counts.indexOf("6"), counts.length - 1, "and keeps nothing after it");
  assert.match(first.stderr, new RegExp(`→ ${counts.length - 1} without the steps it did not need`));
  const actions = doc.states.map((s: Record<string, string>) => s["mbt::actionTaken"]);
  assert.deepEqual(new Set(actions.slice(1)), new Set(["add"]), "the toggles in between are removed");
  assert.match(first.stderr, /rerun with --seed 0x7/);

  // What the saved trace does, and what the test said when it failed on it alone.
  const steps = doc.states.map((s: { "mbt::nondetPicks": { k: { value: { "#bigint": string } } } }, i: number) =>
    i === 0 ? "init" : `add k=${s["mbt::nondetPicks"].k.value["#bigint"]}`
  );
  assert.match(first.stderr, new RegExp(`its steps:\\n${steps.map((s: string, i: number) => `  ${i}\\. ${s}`).join("\\n")}\\n`));
  const file = saved[0]!.slice("0x7_".length);
  assert.match(first.stderr, new RegExp(`the test's output replaying it alone:\\n  \\| ${file} fails with ${counts.length} states`));
  const written = readRunReport(dir).saved;
  assert.ok(written.path.endsWith(join("regressions", saved[0]!)), written.path);
  assert.equal(written.trace, file);
  assert.equal(written.steps, counts.length - 1);
  assert.ok(written.originalSteps > written.steps);
  assert.deepEqual(written.actions, steps);
  assert.match(written.testOutput, new RegExp(`fails with ${counts.length} states`));

  const second = replay(dir, "pass", "--seed", "0x99");
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.seen!.seed, "0x99");
  for (const f of saved) assert.ok(second.seen!.files.includes(`regression_${f}`), f);
  assert.equal(second.seen!.files.filter((f) => f.startsWith("trace_")).length, 20);
  assert.ok(!existsSync(second.seen!.dir), "a passing run removes its traces");
});

test("a bug a committed regression trace already catches does not save more traces", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = replay(dir, "six");
  t.after(() => rmSync(first.seen!.dir, { recursive: true, force: true }));
  const before = regressions(dir);
  const again = replay(dir, "six", "--seed", "0x99");
  t.after(() => rmSync(again.seen!.dir, { recursive: true, force: true }));
  assert.equal(again.code, 1);
  assert.deepEqual(regressions(dir), before);
  assert.match(again.stderr, /regression trace still fails: 0x7_trace_/);
  assert.match(again.stderr, /none saved, since a committed regression trace already fails/);

  const silent = replay(dir, "silent-six");
  t.after(() => rmSync(silent.seen!.dir, { recursive: true, force: true }));
  assert.equal(silent.code, 7, silent.stderr);
  assert.deepEqual(silent.isolated[0]?.files, [`regression_${before[0]}`]);
  assert.match(silent.stderr, /regression trace still fails: 0x7_trace_/);
  assert.deepEqual(regressions(dir), before);
});

test("with --no-shrink a valid report saves the whole trace without fallback", (t) => {
  const dir = project({ reproduce: 3 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "six", "--no-shrink");
  t.after(() => rmSync(r.seen!.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1);
  const [saved] = regressions(dir);
  const doc = JSON.parse(readFileSync(join(dir, "regressions", saved!), "utf8"));
  const kept = /traces kept in (\S+);/.exec(r.stderr)![1]!;
  const original = JSON.parse(readFileSync(join(kept, saved!.slice("0x7_".length)), "utf8"));
  assert.equal(doc.states.length, original.states.length);
  assert.doesNotMatch(r.stderr, /after the first failure/);
  assert.doesNotMatch(r.stderr, /fallback/i);
  assert.deepEqual(r.isolated.map(({ files }) => files), Array.from({ length: 3 }, () => [saved!.slice("0x7_".length)]));
});

test("a failed batch writes a run report, probes at most ten traces, and keeps its artifacts", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "startup", "--seed", "123", "--report", "run-report.json");
  const batch = r.seen!;
  t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 7, r.stderr);
  assert.deepEqual(regressions(dir), []);
  assert.match(r.stderr, /fallback/i);
  assert.match(r.stderr, /unresolved/i);
  assert.match(r.stderr, /10\s*(?:of|\/)\s*20\b/i);
  assert.match(r.stderr, /limit/i);
  assert.equal(batch.seed, "123");
  assert.equal(batch.files.length, 20);
  assert.deepEqual(r.isolated.map(({ files }) => files), orderedFresh(batch.files).slice(0, 10).map((f) => [f]));
  assert.ok(r.isolated.every(({ dir }) => dir !== batch.dir));
  assert.ok(batch.files.every((f) => existsSync(join(batch.dir, f))));
  const coverage = JSON.parse(readFileSync(join(batch.dir, "coverage.json"), "utf8"));
  const data = readRunReport(dir);
  assert.deepEqual(data.counts, { generated: batch.files.length, supplied: batch.files.length, regressions: 0 });
  assert.deepEqual(data.coverage, coverage);
  assert.deepEqual(data.completion, { status: "not-checked" });
  assert.equal(data.replayExitCode, 7);
});

test("an unnamed trace-specific failure saves a trace ending at the first failing state", (t) => {
  const reproduce = 2;
  const dir = project({ reproduce });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "silent-six");
  t.after(() => rmSync(r.seen!.dir, { recursive: true, force: true }));
  assert.equal(r.code, 7, r.stderr);
  assert.match(r.stderr, /fallback/i);
  const batch = r.seen!;
  const ordered = orderedFresh(batch.files);
  const failures = ordered.map((file) => traceCounts(batch.dir, file).includes("6"));
  const firstFailure = failures.indexOf(true);
  const firstPass = failures.indexOf(false);
  assert.ok(firstFailure >= 0 && firstPass >= 0, "the fixture must contain both outcomes");
  const examined = 1 + Math.max(firstFailure, firstPass);
  assert.deepEqual(r.isolated.slice(0, examined).map(({ files }) => files), ordered.slice(0, examined).map((f) => [f]));
  const confirmations = r.isolated.slice(examined, examined + reproduce * 2).map(({ files }) => files);
  assert.deepEqual(confirmations.toSorted(), [
    ...Array.from({ length: reproduce }, () => [ordered[firstFailure]!]),
    ...Array.from({ length: reproduce }, () => [ordered[firstPass]!]),
  ].toSorted());
  const saved = regressions(dir);
  assert.equal(saved.length, 1, r.stderr);
  assert.match(saved[0]!, /^0x7_trace_\d+\.itf\.json$/);
  assert.equal(saved[0], `0x7_${ordered[firstFailure]}`);
  const counts = traceCounts(join(dir, "regressions"), saved[0]!);
  assert.equal(counts.at(-1), "6");
  assert.equal(counts.indexOf("6"), counts.length - 1);
});

test("fallback regression: saves a later candidate when the first does not reproduce", (t) => {
  const dir = project({ traces: 4, reproduce: 2 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "fallback-candidate", "--no-shrink");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 7, r.stderr);
  assert.ok(batch);
  assert.equal(batch.files.length, 4);
  const second = orderedFresh(batch.files)[1]!;
  assert.deepEqual(regressions(dir), [`${batch.seed}_${second}`], r.stderr);
});

test("fallback regression: saves the shortest prefix with the batch exit code", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "fallback-prefix");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 7, r.stderr);
  assert.ok(batch);
  const first = orderedFresh(batch.files)[0]!;
  assert.ok(traceCounts(batch.dir, first).length >= 5, "the first trace must have at least five states");
  const saved = regressions(dir);
  assert.deepEqual(saved, [`${batch.seed}_${first}`], r.stderr);
  const original = JSON.parse(readFileSync(join(batch.dir, first), "utf8")).states;
  const states = JSON.parse(readFileSync(join(dir, "regressions", saved[0]!), "utf8")).states;
  assert.deepEqual(states, original.slice(0, 2));
});

for (const verdict of ["blank", "invalid"]) {
  test(`${verdict === "blank" ? "a" : "an"} ${verdict} failure report falls back to the batch traces`, (t) => {
    const dir = project({ traces: 4 });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const r = replay(dir, verdict);
    const batch = r.seen!;
    t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
    assert.equal(r.code, 8, r.stderr);
    assert.deepEqual(regressions(dir), []);
    assert.equal(batch.files.length, 4);
    assert.deepEqual(r.isolated.map(({ files }) => files), orderedFresh(batch.files).map((f) => [f]));
    assert.match(r.stderr, /fallback/i);
    assert.match(r.stderr, /4\s*(?:of|\/)\s*4\b/i);
    assert.match(r.stderr, /multiple|several|together/i);
    assert.doesNotMatch(r.stderr, /limit/i);
    assert.equal(readFileSync(join(batch.dir, "failed.txt"), "utf8"),
      verdict === "blank" ? " \n\n" : "trace_99999.itf.json\nregression_nonexistent.itf.json\n");
  });
}

test("a singleton returning a different nonzero status cannot explain the batch failure", (t) => {
  const dir = project({ traces: 4 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "different");
  t.after(() => rmSync(r.seen!.dir, { recursive: true, force: true }));
  assert.equal(r.code, 9, r.stderr);
  assert.deepEqual(regressions(dir), []);
  assert.equal(r.isolated.length, 4);
  assert.match(r.stderr, /unresolved/i);
});

for (const { name, verdict, checksSingletons } of [
  { name: "an unnamed signaled batch is unresolved without probing", verdict: "signal-batch", checksSingletons: false },
  { name: "a signaled singleton cannot explain an unnamed batch exiting with code 1", verdict: "signal-singleton", checksSingletons: true },
]) {
  test(name, (t) => {
    const dir = project({ traces: 4 });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const r = replay(dir, verdict, "--report", "run-report.json");
    const batch = r.seen!;
    t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /unresolved/i);
    assert.deepEqual(regressions(dir), []);
    assert.equal(batch.files.length, 4);
    assert.deepEqual(r.isolated.map(({ files }) => files), checksSingletons ? orderedFresh(batch.files).map((f) => [f]) : []);
    assert.ok(batch.files.every((f) => existsSync(join(batch.dir, f))));
    const data = readRunReport(dir);
    assert.deepEqual(data.coverage, JSON.parse(readFileSync(join(batch.dir, "coverage.json"), "utf8")));
    assert.deepEqual(data.completion, { status: "not-checked" });
    assert.equal(data.replayExitCode, checksSingletons ? 1 : null);
  });
}

test("an unreached required observation stops the run before replay and leaves no run report", (t) => {
  const dir = project({ requireObservations: true }, "n == 100");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "pass", "--report", "run-report.json");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /with seed 0x7, Quint observed reached in no trace/);
  assert.equal(r.seen, undefined, "the replay test did not start");
  assert.ok(!existsSync(join(dir, "run-report.json")));
});

test("an observation reached by fewer traces than its required share stops the run before the test", () => {
  const strict = replay(project({ requireObservations: 0.99 }), "pass");
  assert.equal(strict.code, 1);
  assert.match(strict.stderr, /Quint observed reached in \d+ of 20 traces, below the required 99%/);
  assert.equal(strict.seen, undefined);

  const lenient = replay(project({ requireObservations: { reached: 0.05 } }), "pass");
  assert.equal(lenient.code, 0, lenient.stderr);

  const unknown = replay(project({ requireObservations: { nowhere: 0.5 } }), "pass");
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /requireObservations names nowhere, which Quint did not report/);
});

test("a failure that does not repeat when the trace is replayed alone is reported, not saved", () => {
  const together = project();
  const t = replay(together, "together");
  assert.equal(t.code, 1);
  assert.match(t.stderr, /passed all 3 replays on its own, so it is not saved: it fails only together with other traces/);
  assert.deepEqual(regressions(together), []);

  const flaky = project();
  const f = replay(flaky, "flaky");
  assert.equal(f.code, 1);
  assert.match(f.stderr, /is flaky: replayed on its own it failed 1 of 3 times, so it is not saved/);
  assert.deepEqual(regressions(flaky), []);
  assert.match(f.stderr, /rerun with --seed 0x7/);
});

test("a run without max-samples reports coverage of every fresh trace with the overridden seed", (t) => {
  const dir = project({ traces: 5, args: ["--invariant", "small", "--max-steps", "8"] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "run-report.json"), "from a previous run");
  const r = replay(dir, "pass-with-coverage", "--report", "run-report.json", "--seed", "123");
  assert.equal(r.code, 0, r.stderr);
  const batch = r.seen!;
  assert.equal(batch.seed, "123");
  assert.equal(batch.files.length, 5);
  assert.ok(!existsSync(batch.dir), "a passing run removes its traces but not the report");
  assert.match(r.stderr, /reached was observed in \d+ trace\(s\) out of 5 explored/);
  assert.match(r.stderr, /coverage: action \d+, after \d+, state \d+, when \d+, change \d+/);
  assert.ok(batch.coverage?.replayed);
  assert.ok(Object.keys(batch.coverage.replayed).some((u) => u.startsWith("action ")));
  const data = readRunReport(dir);
  assert.deepEqual(data, {
    version: 3,
    corpus: "counter",
    quint: "0.35.0",
    seed: batch.seed,
    source: { kind: "generate", seed: "123", fixedSeed: false },
    requested: { traces: 5 },
    counts: { generated: batch.files.length, supplied: batch.files.length, regressions: 0 },
    coverage: { replayed: batch.coverage.replayed },
    completion: { status: "unverified" },
    timingMs: data.timingMs,
    replayExitCode: 0,
  });
});

test("a stale pool setting fails before replay", (t) => {
  const dir = project({ traces: 4, pool: 20 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "pass");
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /corpora\.counter\.pool is not supported/);
  assert.equal(r.seen, undefined);
});

test("an unwritable run report makes a passing batch exit 1 but still cleans its traces", (t) => {
  const dir = project({ traces: 2 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "pass", "--report", join("missing", "run-report.json"));
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /ENOENT:.*run-report\.json/);
  assert.ok(!existsSync(r.seen!.dir));
  assert.ok(!existsSync(join(dir, "missing")));
});

test("an unwritable run report preserves a failed batch's exit code and diagnostics", (t) => {
  const dir = project({ traces: 2 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "startup", "--report", join("missing", "run-report.json"));
  const batch = r.seen!;
  t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 7, r.stderr);
  assert.match(r.stderr, /could not write run report .*ENOENT/);
  assert.match(r.stderr, /fallback unresolved/i);
  assert.deepEqual(r.isolated.map(({ files }) => files), orderedFresh(batch.files).map((f) => [f]));
  assert.ok(existsSync(join(batch.dir, "coverage.json")));
});

test("committed regression traces are rechecked against the model before the test runs", () => {
  const dir = project();
  replay(dir, "six");
  assert.equal(regressions(dir).length, 1);

  const unchanged = replay(dir, "pass", "--report", "run-report.json");
  assert.equal(unchanged.code, 0, unchanged.stderr);
  assert.match(unchanged.stderr, /1 of 1 regression traces still fit the model/);
  const batch = unchanged.seen!;
  const regressionCount = batch.files.filter((file) => file.startsWith("regression_")).length;
  assert.equal(regressionCount, 1);
  assert.deepEqual(readRunReport(dir).counts, {
    generated: 20, supplied: batch.files.length, regressions: regressionCount,
  });
  assert.deepEqual(readRunReport(dir).completion, { status: "unverified" });

  writeFileSync(join(dir, "counter.qnt"), SPEC("n == 6", "all { n < 100, n' = n + k + 1, flag' = flag }"));
  const changed = replay(dir, "pass");
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /0x7_trace_\d+\.itf\.json: the model now reaches other states from step 1/);
  assert.equal(changed.seen, undefined, "the replay test did not start");

  writeFileSync(join(dir, "counter.qnt"), SPEC("n == 6", "all { n < 1, n' = n + k, flag' = flag }"));
  const impossible = replay(dir, "pass");
  assert.equal(impossible.code, 1);
  assert.match(impossible.stderr, /0x7_trace_\d+\.itf\.json: step 2 is no longer possible in the model/);
});

for (const row of [
  { verdict: "receipt-absent", kit: 1, driver: 0, report: true, shape: "files" },
  { verdict: "receipt-empty", kit: 1, driver: 0, report: true, shape: "files" },
  { verdict: "receipt-unreadable", kit: 1, driver: 0, report: true, shape: "error" },
  { verdict: "receipt-exit7", kit: 7, driver: 7, report: true, shape: "exit7" },
  { verdict: "receipt-absent", kit: 1, driver: 0, report: false, shape: "stderr" },
] as const) {
  test(`${row.verdict} ${row.report ? "with" : "without"} report`, (t) => {
    const dir = project({ traces: 2 });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const r = replay(
      dir,
      row.verdict,
      "--require-completion",
      ...(row.report ? ["--report", "run-report.json"] : []),
    );
    const batch = r.seen!;
    t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
    assert.equal(r.code, row.kit, r.stderr);
    for (const file of batch.files) {
      assert.ok(existsSync(join(batch.dir, file)));
    }
    if (row.shape === "stderr") {
      assert.ok(!existsSync(join(dir, "run-report.json")));
      assert.equal(r.isolated.length, 0);
      assert.ok(r.stderr.includes(batch.files[0]!));
      return;
    }
    const report = readRunReport(dir);
    assert.ok(report);
    assert.equal(report.replayExitCode, row.driver);
    if (row.shape === "exit7") {
      assert.deepEqual(report.completion, { status: "not-checked" });
      assert.match(r.stderr, /fallback unresolved/i);
      assert.ok(r.isolated.length > 0);
      for (const call of r.isolated) assert.equal(call.completed, undefined);
      return;
    }
    assert.equal(r.isolated.length, 0);
    const completion = report.completion;
    if (row.shape === "error") {
      assert.equal(completion.status, "incomplete");
      assert.equal(typeof completion.error, "string");
      assert.ok(completion.error.length > 0);
      return;
    }
    assert.deepEqual(
      { ...completion, missing: [...completion.missing].sort() },
      {
        status: "incomplete",
        missing: [...batch.files].sort(),
        duplicates: [],
        unexpected: [],
      },
    );
  });
}

test("configuration and usage mistakes exit with code 2", () => {
  assert.match(cli(project({ args: ["--seed", "1"] }), "run", "counter", "--", "true").stderr, /--seed is set by/);
  assert.equal(cli(project(), "run", "counter", "--seed", "abc", "--", "true").code, 2);
  assert.equal(cli(project(), "run", "counter", "--observations", "out.log", "--", "true").code, 2);
});

test("--new-seed is gone: random exploration passes a new --seed", () => {
  const r = cli(project(), "run", "counter", "--new-seed", "--", "true");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unexpected option --new-seed/);
});

test("a run on the corpus's fixed seed says so in the log and the report", (t) => {
  const dir = project({ traces: 5 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "pass", "--report", "run-report.json");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /seed 0x7 \(the corpus's fixed seed; pass --seed to explore others\)/);
  assert.deepEqual(readRunReport(dir).source, { kind: "generate", seed: "0x7", fixedSeed: true });
});

/** A batch as another generator would leave it: Quint's traces under other names. */
function supplied(dir: string): { itf: string; files: string[] } {
  const generated = replay(dir, "startup", "--seed", "0x5");
  const itf = join(dir, "connect-out");
  mkdirSync(itf);
  for (const f of generated.seen!.files.filter((f) => f.startsWith("trace_"))) {
    copyFileSync(join(generated.seen!.dir, f), join(itf, f.replace(/^trace_(\d+)/, "Counter-$1")));
  }
  rmSync(generated.seen!.dir, { recursive: true, force: true });
  rmSync(join(dir, "startup.json"), { force: true });
  return { itf, files: readdirSync(itf).sort() };
}

const snapshot = (dir: string) => readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]);

test("with --itf, the supplied batch is replayed as given, without running quint run", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { itf, files } = supplied(dir);
  const before = snapshot(itf);
  // A flag quint run rejects: generating would fail; rechecking and shrinking use other Quint commands.
  const config = JSON.parse(readFileSync(join(dir, "quint-mbt-kit.json"), "utf8"));
  config.corpora.counter.args.push("--no-such-flag");
  writeFileSync(join(dir, "quint-mbt-kit.json"), JSON.stringify(config));

  const passed = replay(dir, "pass", "--itf", itf, "--report", "run-report.json");
  assert.equal(passed.code, 0, passed.stderr);
  assert.deepEqual(passed.seen!.files.sort(), files);
  assert.equal(passed.seen!.seed, undefined, "no seed is invented");
  assert.match(passed.stderr, /generating seed not given/);
  assert.match(passed.stderr, /coverage: action \d+, after \d+, state \d+/);
  const data = readRunReport(dir);
  assert.equal(data.seed, null);
  assert.deepEqual(data.source, { kind: "itf", dir: itf });
  assert.deepEqual(data.counts, { generated: files.length, supplied: files.length, regressions: 0 });

  const failed = replay(dir, "six", "--itf", itf);
  t.after(() => rmSync(failed.seen!.dir, { recursive: true, force: true }));
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stderr, /after the first failure/, "the failed trace is shrunk");
  const [saved] = regressions(dir);
  assert.match(saved!, /^Counter-\d+\.itf\.json$/);
  const doc = JSON.parse(readFileSync(join(dir, "regressions", saved!), "utf8"));
  assert.deepEqual(doc["#meta"]["quint-mbt-kit"], { quint: "0.35.0", spec: "counter.qnt", trace: saved });
  assert.match(failed.stderr, new RegExp(`rerun with --itf ${itf}`));
  assert.deepEqual(snapshot(itf), before, "the caller's files are untouched");

  // The same batch with its seed: the saved regression is replayed alongside it and already catches the bug.
  const again = replay(dir, "six", "--itf", itf, "--seed", "0x5");
  t.after(() => rmSync(again.seen!.dir, { recursive: true, force: true }));
  assert.equal(again.code, 1);
  assert.equal(again.seen!.seed, "0x5");
  assert.ok(again.seen!.files.includes(`regression_${saved}`));
  assert.match(again.stderr, /1 of 1 regression traces still fit the model/);
  assert.match(again.stderr, /none saved, since a committed regression trace already fails/);
  assert.deepEqual(snapshot(itf), before);
});

test("with --itf and --seed, the saved trace records the generator's seed", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { itf } = supplied(dir);
  const r = replay(dir, "six", "--itf", itf, "--seed", "0x5", "--no-shrink");
  t.after(() => rmSync(r.seen!.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  const [saved] = regressions(dir);
  assert.match(saved!, /^0x5_Counter-\d+\.itf\.json$/);
  assert.equal(JSON.parse(readFileSync(join(dir, "regressions", saved!), "utf8"))["#meta"]["quint-mbt-kit"].seed, "0x5");
  assert.match(r.stderr, new RegExp(`rerun with --itf ${itf} --seed 0x5\\n`), "the rerun hint keeps the seed");
});

test("with --itf, requireObservations uses the generator's Quint counts and never counts the files", (t) => {
  const dir = project({ requireObservations: 0.5 });
  const source = project();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  });
  const { itf } = supplied(source);
  const missing = replay(dir, "pass", "--itf", itf);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /requireObservations needs Quint's counts .*--observations/);
  assert.equal(missing.seen, undefined);

  const low = join(dir, "low.txt");
  writeFileSync(low, "[ok] No violation found\nObservations:\nreached was observed in 3 trace(s) out of 20 explored (15.00%)\n");
  const short = replay(dir, "pass", "--itf", itf, "--observations", low);
  assert.equal(short.code, 1);
  assert.match(short.stderr, /in .*low\.txt, Quint observed reached in 3 of 20 traces, below the required 50%/);
  assert.equal(short.seen, undefined);

  const high = join(dir, "high.txt");
  writeFileSync(high, "Observations:\nreached was observed in 12 trace(s) out of 20 explored (60.00%)\n");
  const ok = replay(dir, "pass", "--itf", itf, "--observations", high);
  assert.equal(ok.code, 0, ok.stderr);
});

test("--itf refuses traces without MBT metadata, such as quint test output, before creating anything", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const itf = join(dir, "tests");
  mkdirSync(itf);
  writeFileSync(join(itf, "sixRun_0.itf.json"), JSON.stringify({ states: [{ n: { "#bigint": "0" }, flag: false }] }));
  const temps = () => readdirSync(tmpdir()).filter((f) => f.startsWith("quint-mbt-kit-") && !f.startsWith("quint-mbt-kit-test-")).sort();
  const before = temps();
  const r = replay(dir, "pass", "--itf", itf);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /sixRun_0\.itf\.json: states lack mbt::actionTaken/);
  assert.equal(r.seen, undefined);
  assert.deepEqual(temps(), before, "a refused batch leaves no temporary directory");
});

test("--itf refuses the corpus's regressions directory, where failures are saved", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "regressions"));
  const r = replay(dir, "pass", "--itf", join(dir, "regressions"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /is the corpus's regressions directory/);
  assert.equal(r.seen, undefined);
});

test("--report rejects missing, empty, and repeated values without consuming the replay command", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const opts of [["--report"], ["--report", ""], ["--report", "--no-shrink"]]) {
    const r = replay(dir, "pass", ...opts);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /--report needs a value/);
    assert.equal(r.seen, undefined);
  }
  const repeated = replay(dir, "pass", "--report", "first.json", "--report", "second.json");
  assert.equal(repeated.code, 2, repeated.stderr);
  assert.match(repeated.stderr, /--report may only be specified once/);
  assert.equal(repeated.seen, undefined);
});

test("opted-in completion receipts verify any order and keep incomplete batches", (t) => {
  const dir = project({ traces: 2 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seeded = replay(dir, "seed-regression");
  assert.equal(seeded.code, 0, seeded.stderr);
  assert.ok(existsSync(join(dir, "regressions", "saved.itf.json")));

  const reg = "regression_saved.itf.json";
  const counts = { generated: 2, supplied: 3, regressions: 1 };
  const fit = /1 of 1 regression traces still fit the model/;

  const pass = replay(dir, "pass", "--report", "run-report.json");
  assert.equal(pass.code, 0, pass.stderr);
  assert.match(pass.stderr, fit);
  assert.deepEqual(pass.isolated, []);
  const passBatch = pass.seen!;
  assert.equal(passBatch.completed, undefined);
  assert.ok(!existsSync(passBatch.dir));
  const passReport = readRunReport(dir);
  assert.equal(passReport.replayExitCode, 0);
  assert.deepEqual(passReport.counts, counts);
  assert.deepEqual(passReport.completion, { status: "unverified" });
  const fresh = passBatch.files.filter((file) => !file.startsWith("regression_")).toSorted();
  assert.equal(fresh.length, 2);
  const first = fresh[0]!;
  const second = fresh[1]!;

  const check = (
    verdict: string,
    completion: { status: string; missing?: string[]; duplicates?: string[]; unexpected?: string[] },
    kept: boolean,
  ) => {
    const r = replay(dir, verdict, "--report", "run-report.json", "--require-completion");
    assert.equal(r.code, kept ? 1 : 0, r.stderr);
    assert.match(r.stderr, fit);
    assert.deepEqual(r.isolated, []);
    const batch = r.seen!;
    t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
    assert.equal(existsSync(batch.dir), kept);
    assert.equal(dirname(batch.completed!), batch.dir);
    const data = readRunReport(dir);
    assert.equal(data.replayExitCode, 0);
    assert.deepEqual(data.counts, counts);
    assert.deepEqual(data.completion, completion);
  };

  check("receipt-reverse", { status: "verified" }, false);
  check("receipt-duplicate", { status: "incomplete", missing: [second], duplicates: [first], unexpected: [] }, true);
  check("receipt-skip-regression", { status: "incomplete", missing: [reg], duplicates: [], unexpected: [] }, true);
  check("receipt-alias", { status: "incomplete", missing: [first], duplicates: [], unexpected: [`./${first}`] }, true);
});

test("the corpus's TypeScript backend revalidates saved traces without installing Rust", async (t) => {
  for (const backend of [["--backend", "typescript"], ["--backend=typescript"]]) {
    await t.test(backend.join(" "), (t) => {
      const dir = project({ traces: 2, args: ["--invariant", "small", "--max-steps", "8", ...backend] });
      t.after(() => rmSync(dir, { recursive: true, force: true }));

      const seeded = replay(dir, "seed-regression");
      assert.equal(seeded.code, 0, seeded.stderr);
      assert.deepEqual(regressions(dir), ["saved.itf.json"]);

      const quintHome = mkdtempSync(join(dir, "quint-home-"));
      const receipts = join(dir, "receipt-reverse.json");
      const r = spawnSync(process.execPath, [
        CLI, "run", "counter", "--report", "run-report.json", "--require-completion",
        "--", process.execPath, "replay.mjs", "receipt-reverse", receipts,
      ], { cwd: dir, encoding: "utf8", env: { ...process.env, QUINT_HOME: quintHome } });
      const [batch] = readCalls(receipts);
      if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));

      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /1 of 1 regression traces still fit the model/);
      assert.ok(batch?.files.includes("regression_saved.itf.json"));
      const report = readRunReport(dir);
      assert.deepEqual(report.counts, { generated: 2, supplied: 3, regressions: 1 });
      assert.deepEqual(report.completion, { status: "verified" });
      assert.ok(!readdirSync(quintHome).some((name) => name.startsWith("rust-evaluator")));
    });
  }
});

const CHECK = "commit-delivery.applied";

function recordedChecks(report: string): { invocation: number; record: { trace: string; check: string; step?: number } }[] {
  const path = `${report}.checks`;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trimEnd().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

function readSaved(dir: string) {
  const saved = regressions(dir);
  assert.equal(saved.length, 1);
  const name = saved[0]!;
  const doc = JSON.parse(readFileSync(join(dir, "regressions", name), "utf8")) as {
    states: unknown[];
    "#meta": { timestamp?: unknown; "quint-mbt-kit": { quint: string; spec: string; seed: string; trace: string } };
  };
  assert.ok(Array.isArray(doc.states) && doc.states.length > 0, `${name} is a parseable ITF trace`);
  assert.equal(doc["#meta"].timestamp, undefined);
  return { name, doc };
}

function assertOrigin(
  doc: { "#meta": { "quint-mbt-kit": { quint: string; spec: string; seed: string; trace: string } } },
  seed: string,
  file: string,
) {
  const origin = doc["#meta"]["quint-mbt-kit"];
  assert.equal(origin.quint, "0.35.0");
  assert.equal(origin.spec, "counter.qnt");
  assert.equal(origin.seed, seed);
  assert.equal(origin.trace, file);
}

function cutLength(isolated: readonly { lengths: readonly number[] }[]): number | undefined {
  const full = isolated[0]?.lengths[0];
  if (full === undefined) return undefined;
  return isolated.find((call) => (call.lengths[0] ?? full) < full)?.lengths[0];
}

test("calibration: a not-applied delivery reports commit-delivery.applied and a crash does not", (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const traces = mkdtempSync(join(tmpdir(), "quint-mbt-kit-calibrate-"));
  t.after(() => rmSync(traces, { recursive: true, force: true }));
  writeFileSync(join(traces, "trace_1.itf.json"), JSON.stringify({ states: [{ action: "Init", applied: false }, { action: "Enqueue", applied: false }, { action: "Commit", applied: true }] }));
  const run = (actual: string) => {
    const failures = join(traces, `${actual}-failures.jsonl`);
    const failed = join(traces, `${actual}-failed.txt`);
    const r = spawnSync(process.execPath, [join(dir, "replay.mjs"), "calibrate", join(traces, `${actual}.json`)], {
      encoding: "utf8",
      env: {
        ...process.env,
        QUINT_MBT_KIT_TRACES: traces,
        QUINT_MBT_KIT_FAILURES: failures,
        QUINT_MBT_KIT_FAILED: failed,
        QUINT_MBT_KIT_ACTUAL: actual,
      } as NodeJS.ProcessEnv,
    });
    return {
      code: r.status,
      stderr: r.stderr,
      failures: existsSync(failures) ? readFileSync(failures, "utf8") : "",
      failed: existsSync(failed) ? readFileSync(failed, "utf8") : "",
    };
  };
  const clean = run("applied");
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.failures, "");
  const miss = run("not-applied");
  assert.equal(miss.code, 1, miss.stderr);
  assert.deepEqual(JSON.parse(miss.failures), { trace: "trace_1.itf.json", check: CHECK, step: 2 });
  const crash = run("crash");
  assert.equal(crash.code, 1, crash.stderr);
  assert.equal(crash.failures, "");
  assert.match(crash.stderr, /queue assertion failed/);
  assert.doesNotMatch(`${crash.failures}\n${crash.failed}`, /commit-delivery\.applied/);
});

test("a structured report saves a shorter trace with the original origin when the step moves", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = `0x${"0".repeat(230)}7`;
  const r = replay(dir, "check-applied", "--seed", seed);
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  assert.equal(batch.seed, seed);
  assert.match(r.stderr, /fresh traces failed/);
  assert.doesNotMatch(r.stderr, /fallback/i);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states as unknown[];
  assert.ok(original.length >= 4, `${file} needs room for a moved step`);
  const { name, doc } = readSaved(dir);
  assert.equal(name, `${batch.seed}_${file}`);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original.slice(0, 2));
  assert.equal(cutLength(r.isolated), 1, "a structured report tries the shortest prefix first");
  const checks = recordedChecks(join(dir, "check-applied.json"));
  const batchChecks = checks.filter((item) => item.invocation === 1).map((item) => item.record);
  assert.equal(batchChecks[0]?.check, CHECK);
  assert.equal(batchChecks[1]?.check, "queue-order", "a later record for the same basename is not the identity");
  assert.equal(batchChecks[0]?.trace, file);
  assert.ok(batchChecks.some((item) => item.trace !== file && item.check.startsWith("only-")));
  const step = original.length - 1;
  const total = batch.files.filter((name) => name.startsWith("trace_")).length;
  assert.match(r.stderr, new RegExp(`${total} fresh traces failed; ${file} failed check commit-delivery\\.applied at step ${step}`));
  assert.doesNotMatch(r.stderr, /only-/);
  assert.doesNotMatch(r.stderr, /queue-order/);
  const linkPath = join(dir, "check-applied.json.hard");
  const savedPath = join(dir, "regressions", name);
  if (process.platform !== "win32") {
    assert.equal(statSync(savedPath).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(readFileSync(linkPath, "utf8")).states, original);
  const moved = checks.find((item) => item.invocation > 1 && item.record.step === 1);
  assert.ok(moved);
  assert.notEqual(moved.record.step, batchChecks[0]?.step);
});

test("a structured report keeps the shortest prefix whose check matches when later prefixes do not", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "check-nonmonotonic");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  assert.match(r.stderr, /fresh traces failed/);
  assert.doesNotMatch(r.stderr, /fallback/i);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states as unknown[];
  assert.ok(original.length >= 4, `${file} must be long enough for a nonmonotonic prefix`);
  const { doc } = readSaved(dir);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original.slice(0, 2));
  assert.notDeepEqual(doc.states, original.slice(0, 1), "the same exit code with another check is not a reproduction");
  assert.equal(cutLength(r.isolated), 1);
  const batchCheck = recordedChecks(join(dir, "check-nonmonotonic.json")).find((item) => item.invocation === 1)?.record;
  assert.equal(batchCheck?.check, CHECK);
  assert.equal(batchCheck?.step, undefined, "step is optional and not part of the check identity");
});

test("a filename-only report still starts shrinking with binary search", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "named-binary");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  assert.doesNotMatch(r.stderr, /fallback/i);
  const full = r.isolated[0]?.lengths[0];
  assert.ok(full !== undefined && full >= 4, `selected trace length ${full} cannot distinguish binary search`);
  const cut = cutLength(r.isolated);
  assert.ok(cut !== undefined && cut > 1, `filename-only shrinking started at ${cut}, not a midpoint`);
});

test("a wrong check or a zero exit cannot replace the confirmed original", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "check-wrong");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states;
  const { doc } = readSaved(dir);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original);
});

test("a shorter trace with no failure report cannot replace the confirmed original", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "missing-shrink");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states;
  const { doc } = readSaved(dir);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original);
  assert.match(r.stderr, /fresh traces failed/);
  assert.doesNotMatch(r.stderr, /fallback/i);
});

test("a confirmation missing its structured report saves nothing even when the filename matches", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "missing-confirm");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(regressions(dir), []);
  assert.match(r.stderr, /fresh traces failed/);
  assert.match(r.stderr, /not saved/);
  assert.doesNotMatch(r.stderr, /fallback/i);
});

test("a signaled confirmation is not a reproduction and saves nothing", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "signal-check");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(regressions(dir), []);
  assert.match(r.stderr, /fresh traces failed/);
  assert.match(r.stderr, /not saved/);
  assert.doesNotMatch(r.stderr, /fallback/i);
});

test("a flaky structured failure saves no regression", (t) => {
  const dir = project({ traces: 4 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "flaky-check");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(regressions(dir), []);
  assert.match(r.stderr, /is flaky: replayed on its own it reproduced check commit-delivery\.applied 1 of 3 times/);
  assert.doesNotMatch(r.stderr, /fallback/i);
});

test("a shorter candidate that misses final confirmation leaves the original trace", (t) => {
  const dir = project({ traces: 4, reproduce: 2 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "final-mismatch");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states;
  assert.ok(original.length >= 3);
  assert.ok(r.isolated.some((call) => call.lengths[0] === 2), "the shorter candidate was replayed");
  const { doc } = readSaved(dir);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original);
  const shortChecks = recordedChecks(join(dir, "final-mismatch.json")).filter((item) => item.record.step === 1);
  assert.equal(shortChecks.at(-1)?.record.check, "queue-order");
  assert.ok(shortChecks.length >= 2 && shortChecks.slice(0, -1).every((item) => item.record.check === CHECK));
});

test("a shrink error leaves the confirmed original intact", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "shrink-error");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states;
  assert.ok(r.isolated.some((call) => (call.lengths[0] ?? original.length) < original.length), r.stderr);
  const { doc } = readSaved(dir);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original);
});

test("--no-shrink saves a confirmed structured failure once and does not replay prefixes", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "check-applied", "--no-shrink");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 1, r.stderr);
  assert.ok(batch);
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const original = JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states;
  const { doc } = readSaved(dir);
  assertOrigin(doc, batch.seed, file);
  assert.deepEqual(doc.states, original);
  assert.deepEqual(r.isolated.map(({ files, lengths }) => ({ files, lengths })), [{ files: [file], lengths: [original.length] }]);
  assert.doesNotMatch(r.stderr, /after the first failure/);
  assert.doesNotMatch(r.stderr, /fallback/i);
});

test("each malformed comparison report keeps the batch exit and does not isolate or save", (t) => {
  for (const verdict of ["decoy-json", "decoy-empty", "decoy-missing", "decoy-path", "decoy-step", "decoy-corrupt-first"]) {
    const dir = project({ traces: 4, reproduce: 1 });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const r = replay(dir, verdict);
    const batch = r.seen;
    if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
    assert.equal(r.code, 8, `${verdict}\n${r.stderr}`);
    assert.deepEqual(r.isolated, [], verdict);
    assert.deepEqual(regressions(dir), [], verdict);
    assert.match(r.stderr, /fallback unresolved: malformed \$QUINT_MBT_KIT_FAILURES from line 1/);
    assert.doesNotMatch(r.stderr, /fresh traces failed/);
  }
});

test("the same check id on a different basename does not save a regression", (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "decoy-other-basename");
  const batch = r.seen;
  if (batch) t.after(() => rmSync(batch.dir, { recursive: true, force: true }));
  assert.equal(r.code, 8, r.stderr);
  assert.equal(r.isolated.length, 1);
  assert.deepEqual(regressions(dir), []);
  const checks = recordedChecks(join(dir, "decoy-other-basename.json"));
  const batchCheck = checks.find((item) => item.invocation === 1)?.record;
  const alone = checks.find((item) => item.invocation === 2)?.record;
  assert.equal(batchCheck?.check, CHECK);
  assert.equal(alone?.check, CHECK);
  assert.ok(batchCheck?.trace);
  assert.notEqual(alone?.trace, batchCheck?.trace);
  assert.match(r.stderr, /did not reproduce check commit-delivery\.applied/);
  assert.match(r.stderr, /not saved/);
});

test("interrupting shrink leaves the original regression present and parseable", { timeout: 240_000 }, async (t) => {
  const dir = project({ traces: 4, reproduce: 1 });
  const report = join(dir, "hold-shrink.json");
  const child = spawn(process.execPath, [CLI, "run", "counter", "--", process.execPath, "replay.mjs", "hold-shrink", report], {
    cwd: dir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  const { promise: closed, resolve: onClose } = Promise.withResolvers<void>();
  child.once("close", () => onClose());
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout?.resume();
  const stop = (signal: NodeJS.Signals) => {
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-pid, signal); } catch { /* already gone */ }
    try { process.kill(pid, signal); } catch { /* already gone */ }
  };
  t.after(async () => {
    stop("SIGKILL");
    await closed;
    for (const call of readCalls(report)) rmSync(call.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  // The blocked shrink replay is the signal. The abort only bounds a Quint run that never reaches it.
  const until = async (ready: () => boolean, signal: AbortSignal) => {
    if (ready() || child.exitCode !== null || child.signalCode !== null) return ready();
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    const finish = () => {
      if (signal.aborted) reject(new Error(`timed out\n${stderr}`));
      else if (ready() || child.exitCode !== null || child.signalCode !== null) resolve(ready());
    };
    const watcher = watch(dir, finish);
    signal.addEventListener("abort", finish);
    child.stderr?.on("data", finish);
    child.once("close", finish);
    finish();
    try {
      return await promise;
    } finally {
      watcher.close();
      signal.removeEventListener("abort", finish);
      child.stderr?.off("data", finish);
      child.off("close", finish);
    }
  };
  assert.ok(await until(() => readCalls(report).some((call) => call.lengths.length === call.files.length && call.files.length > 0), AbortSignal.timeout(180_000)), stderr);
  const batch = readCalls(report)[0]!;
  const file = orderedFresh(batch.files.filter((name) => name.startsWith("trace_")))[0]!;
  const full = batch.lengths[batch.files.indexOf(file)];
  if (full === undefined || full < 2) assert.fail(`${file} has ${full} states; shrink would not start`);
  const shrinking = () => readCalls(report).some((call) => {
    const length = call.lengths[0];
    return call.files.length === 1 && length !== undefined && length < full;
  });
  assert.ok(await until(shrinking, AbortSignal.timeout(60_000)), stderr);
  const savedPath = join(dir, "regressions", `${batch.seed}_${file}`);
  assert.ok(existsSync(savedPath), "the original regression is saved before shrink finishes");
  const before = readFileSync(savedPath, "utf8");
  const doc = JSON.parse(before) as {
    states: unknown[];
    "#meta": { timestamp?: unknown; "quint-mbt-kit": { seed: string; trace: string } };
  };
  assert.ok(Array.isArray(doc.states) && doc.states.length === full, "the saved file is a complete ITF trace");
  assert.equal(doc["#meta"].timestamp, undefined);
  assert.equal(doc["#meta"]["quint-mbt-kit"].trace, file);
  assert.equal(doc["#meta"]["quint-mbt-kit"].seed, batch.seed);
  assert.deepEqual(doc.states, JSON.parse(readFileSync(join(batch.dir, file), "utf8")).states);
  stop("SIGTERM");
  // Real-process shutdown deadline if SIGTERM is ignored; cancelled on child close; never a readiness delay.
  const killTimer = setTimeout(() => stop("SIGKILL"), 5_000);
  try {
    await closed;
  } finally {
    clearTimeout(killTimer);
  }
  assert.equal(readFileSync(savedPath, "utf8"), before, "stopping shrink does not replace or truncate the original");
});

test("docs list names every shipped document with a description, and docs show prints one", () => {
  const dir = mkdtempSync(join(tmpdir(), "quint-mbt-kit-docs-"));
  const listed = spawnSync(process.execPath, [CLI, "docs", "list"], { cwd: dir, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const { results, help } = JSON.parse(listed.stdout);
  const shipped = readdirSync(fileURLToPath(new URL("../docs/", import.meta.url))).map((f) => f.replace(/\.md$/, "")).sort();
  assert.deepEqual(results.map((r: { name: string }) => r.name), shipped);
  for (const r of results) assert.ok(r.description.length > 20, r.name);
  assert.match(help, /docs show <name>/);

  const shown = spawnSync(process.execPath, [CLI, "docs", "show", "replay-test"], { cwd: dir, encoding: "utf8" });
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /^# The replay test/);
  assert.match(shown.stdout, /QUINT_MBT_KIT_FAILED/);

  const unknown = spawnSync(process.execPath, [CLI, "docs", "show", "nope"], { cwd: dir, encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no document nope; known: .*troubleshooting/);
});

test("--version, --help and errors point a coding agent to the docs", () => {
  const dir = mkdtempSync(join(tmpdir(), "quint-mbt-kit-docs-"));
  const version = spawnSync(process.execPath, [CLI, "--version"], { cwd: dir, encoding: "utf8" });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^quint-mbt-kit \d+\.\d+\.\d+/);
  assert.match(version.stderr, /coding agent, run `quint-mbt-kit docs list`/);
  const help = spawnSync(process.execPath, [CLI, "--help"], { cwd: dir, encoding: "utf8" });
  assert.match(help.stdout, /coding agent, run `quint-mbt-kit docs list`/);
  const failed = spawnSync(process.execPath, [CLI, "run", "counter", "--", "true"], { cwd: dir, encoding: "utf8" });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /quint-mbt-kit docs show troubleshooting/);
});
