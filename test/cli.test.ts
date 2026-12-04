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
//   six      : traces that reach n == 6 fail, are listed in $QUINT_MBT_KIT_FAILED, and fail the run
//   together : like six, but only when it is given more than one trace
//   flaky    : like six, but only on every other invocation
//   silent   : exit 1 without listing anything
// It writes the trace files it was given to <report file>.
const REPLAY = `import fs from "node:fs";
const [verdict, report] = process.argv.slice(2);
const dir = process.env.QUINT_MBT_KIT_TRACES;
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".itf.json"));
fs.writeFileSync(report, JSON.stringify({ dir, files, seed: process.env.QUINT_MBT_KIT_SEED }));
const invocation = (fs.existsSync(report + ".n") ? Number(fs.readFileSync(report + ".n", "utf8")) : 0) + 1;
fs.writeFileSync(report + ".n", String(invocation));
const reachesSix = (f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8")).states.some((s) => s.n["#bigint"] === "6");
const failing = verdict === "six" || (verdict === "together" && files.length > 1) || (verdict === "flaky" && invocation % 2 === 1);
const failed = failing ? files.filter(reachesSix) : [];
if (verdict !== "silent") for (const f of failed) fs.appendFileSync(process.env.QUINT_MBT_KIT_FAILED, f + "\\n");
process.exit(verdict === "silent" || failed.length > 0 ? 1 : 0);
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
  const seen = existsSync(report)
    ? (JSON.parse(readFileSync(report, "utf8")) as { dir: string; files: string[]; seed: string })
    : undefined;
  return { ...r, seen };
}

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

test("a bug a committed regression trace already catches does not save more traces", () => {
  const dir = project();
  replay(dir, "six");
  const before = regressions(dir);
  const again = replay(dir, "six", "--new-seed");
  assert.equal(again.code, 1);
  assert.deepEqual(regressions(dir), before);
  assert.match(again.stderr, /regression trace still fails: 0x7_trace_/);
  assert.match(again.stderr, /none saved, since a committed regression trace already fails/);
});

test("with --no-shrink the failed trace is saved whole", () => {
  const dir = project();
  const r = replay(dir, "six", "--no-shrink");
  assert.equal(r.code, 1);
  const [saved] = regressions(dir);
  const doc = JSON.parse(readFileSync(join(dir, "regressions", saved!), "utf8"));
  const kept = /traces kept in (\S+);/.exec(r.stderr)![1]!;
  const original = JSON.parse(readFileSync(join(kept, saved!.slice("0x7_".length)), "utf8"));
  assert.equal(doc.states.length, original.states.length);
  assert.doesNotMatch(r.stderr, /after the first failure/);
});

test("a failing test that lists nothing saves nothing and keeps the traces for inspection", () => {
  const dir = project();
  const r = replay(dir, "silent", "--seed", "123");
  assert.equal(r.code, 1);
  assert.deepEqual(regressions(dir), []);
  assert.match(r.stderr, /listed no failed traces/);
  assert.ok(existsSync(r.seen!.dir));
  assert.equal(r.seen!.seed, "123");
});

test("with requireObservations, an observation no trace reaches stops the run before the test", () => {
  const dir = project({ requireObservations: true }, "n == 100");
  const r = replay(dir, "pass");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /with seed 0x7, Quint observed reached in no trace/);
  assert.equal(r.seen, undefined, "the replay test did not start");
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

test("with a pool, only the traces chosen for coverage are replayed, and coverage is reported", () => {
  const dir = project({ traces: 5, pool: 20, args: ["--invariant", "small", "--max-samples", "20", "--max-steps", "8"] });
  const r = replay(dir, "pass");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.seen!.files.filter((f) => f.startsWith("trace_")).length, 5);
  assert.match(r.stderr, /replaying 5 of 20 generated traces/);
  assert.match(r.stderr, /coverage: action \d+\/\d+, after \d+\/\d+, state \d+\/\d+, when \d+\/\d+, change \d+\/\d+/);
});

test("committed regression traces are rechecked against the model before the test runs", () => {
  const dir = project();
  replay(dir, "six");
  assert.equal(regressions(dir).length, 1);

  const unchanged = replay(dir, "pass");
  assert.equal(unchanged.code, 0, unchanged.stderr);
  assert.match(unchanged.stderr, /1 of 1 regression traces still fit the model/);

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
