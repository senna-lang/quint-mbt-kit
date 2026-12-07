// Runs the CLI against the real pinned Quint (fetched by npx on first use, which
// needs network access) on a small counter specification. The
// replay test is a stand-in script whose verdict each test chooses.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
// Each invocation records the trace files and directory it was given.
const REPLAY = `import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
const [verdict, report] = process.argv.slice(2);
const dir = process.env.QUINT_MBT_KIT_TRACES;
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".itf.json"));
const coverage = verdict === "pass-with-coverage" ? JSON.parse(fs.readFileSync(dir + "/coverage.json", "utf8")) : undefined;
fs.appendFileSync(report, JSON.stringify({ dir, files, seed: process.env.QUINT_MBT_KIT_SEED, coverage }) + "\\n");
const invocation = (fs.existsSync(report + ".n") ? Number(fs.readFileSync(report + ".n", "utf8")) : 0) + 1;
fs.writeFileSync(report + ".n", String(invocation));
const reachesSix = (f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8")).states.some((s) => s.n["#bigint"] === "6");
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
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr };
}

function replay(dir: string, verdict: string, ...runOptions: string[]) {
  const report = join(dir, `${verdict}.json`);
  rmSync(report, { force: true });
  const r = cli(dir, "run", "counter", ...runOptions, "--", process.execPath, "replay.mjs", verdict, report);
  const calls = existsSync(report)
    ? readFileSync(report, "utf8").trimEnd().split("\n").map((line) =>
      JSON.parse(line) as { dir: string; files: string[]; seed: string; coverage?: { replayed: Record<string, number>; pool?: Record<string, number> } })
    : [];
  const [batch, ...isolated] = calls;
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
  const first = replay(dir, "six");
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

  const second = replay(dir, "pass", "--new-seed");
  assert.equal(second.code, 0, second.stderr);
  assert.notEqual(second.seen!.seed, "0x7");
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
  const again = replay(dir, "six", "--new-seed");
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
  assert.deepEqual(data.counts, { generated: batch.files.length, selected: batch.files.length, regressions: 0 });
  assert.deepEqual(data.coverage, coverage);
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
  const dir = project({ traces: 4, pool: 20, reproduce: 2 });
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
  test(`${verdict === "blank" ? "a" : "an"} ${verdict} failure report falls back to just the selected batch traces`, (t) => {
    const dir = project({ traces: 4, pool: 20 });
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
  const dir = project({ traces: 4, pool: 20 });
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
    const dir = project({ traces: 4, pool: 20 });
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

test("a pool without max-samples writes a persistent run report with the overridden seed", (t) => {
  const dir = project({ traces: 5, pool: 20, args: ["--invariant", "small", "--max-steps", "8"] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "run-report.json"), "from a previous run");
  const r = replay(dir, "pass-with-coverage", "--report", "run-report.json", "--seed", "123");
  assert.equal(r.code, 0, r.stderr);
  const batch = r.seen!;
  assert.equal(batch.seed, "123");
  assert.equal(batch.files.length, 5);
  assert.ok(!existsSync(batch.dir), "a passing run removes its traces but not the report");
  assert.match(r.stderr, /reached was observed in \d+ trace\(s\) out of 20 explored/);
  assert.match(r.stderr, /replaying 5 of 20 generated traces/);
  assert.match(r.stderr, /coverage: action \d+\/\d+, after \d+\/\d+, state \d+\/\d+, when \d+\/\d+, change \d+\/\d+/);
  assert.ok(batch.coverage?.pool);
  const data = readRunReport(dir);
  assert.deepEqual(data, {
    version: 1,
    corpus: "counter",
    quint: "0.35.0",
    seed: batch.seed,
    requested: { traces: 5, pool: 20 },
    counts: { generated: 20, selected: batch.files.length, regressions: 0 },
    coverage: batch.coverage,
    timingMs: data.timingMs,
    replayExitCode: 0,
  });
});

test("an unpooled run without max-samples reports matching generation and replay counts", (t) => {
  const dir = project({ traces: 4, args: ["--invariant", "small", "--max-steps", "8"] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = replay(dir, "pass-with-coverage", "--report", "run-report.json");
  assert.equal(r.code, 0, r.stderr);
  const batch = r.seen!;
  assert.equal(batch.files.length, 4);
  assert.match(r.stderr, /reached was observed in \d+ trace\(s\) out of 4 explored/);
  const data = readRunReport(dir);
  assert.deepEqual(data.requested, { traces: 4, pool: null });
  assert.deepEqual(data.counts, { generated: batch.files.length, selected: batch.files.length, regressions: 0 });
  assert.ok(batch.coverage?.replayed);
  assert.deepEqual(data.coverage, { replayed: batch.coverage.replayed });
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
    generated: 20, selected: batch.files.length - regressionCount, regressions: regressionCount,
  });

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

test("configuration and usage mistakes exit with code 2", () => {
  assert.match(cli(project({ args: ["--seed", "1"] }), "run", "counter", "--", "true").stderr, /--seed is set by/);
  assert.equal(cli(project(), "run", "counter", "--seed", "abc", "--", "true").code, 2);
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
