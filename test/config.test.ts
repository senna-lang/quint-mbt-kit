import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, UsageError } from "../src/config.ts";

const base = (corpus: Record<string, unknown>) => ({
  quint: "0.35.0",
  corpora: { c: { spec: "m.qnt", seed: "0x1", traces: 5, regressions: "test/regressions", ...corpus } },
});

test("paths are resolved against the config file's directory", () => {
  const c = parseConfig(base({}), "/repo").corpora.get("c")!;
  assert.equal(c.spec, "/repo/m.qnt");
  assert.equal(c.specPath, "m.qnt");
  assert.equal(c.regressions, "/repo/test/regressions");
});

test("requireObservations takes yes, one share for every observation, or a share per observation", () => {
  const req = (v: unknown) => parseConfig(base({ requireObservations: v }), "/repo").corpora.get("c")!.requireObservations;
  assert.equal(req(undefined), undefined);
  assert.deepEqual(req(true), { all: 0, byName: {} });
  assert.deepEqual(req(0.1), { all: 0.1, byName: {} });
  assert.deepEqual(req({ reached: 0.25 }), { all: 0, byName: { reached: 0.25 } });
  assert.throws(() => req(1.5), /share above 0 and at most 1/);
  assert.throws(() => req({ reached: 0 }), /reached must be a share/);
});

test("a failed trace is replayed alone three times unless reproduce says otherwise", () => {
  assert.equal(parseConfig(base({}), "/repo").corpora.get("c")!.reproduce, 3);
  assert.equal(parseConfig(base({ reproduce: 5 }), "/repo").corpora.get("c")!.reproduce, 5);
  assert.throws(() => parseConfig(base({ reproduce: 0 }), "/repo"), /reproduce must be a positive integer/);
});

test("flags that shape the trace corpus cannot be set through args", () => {
  for (const flag of ["--seed", "--n-traces=3", "--out-itf", "--mbt"]) {
    assert.throws(() => parseConfig(base({ args: [flag] }), "/repo"), UsageError, flag);
  }
});

test("a corpus without a regressions directory is rejected", () => {
  assert.throws(() => parseConfig(base({ regressions: undefined }), "/repo"), /regressions/);
});

test("the Quint version must be exact so every machine runs the same generator", () => {
  assert.throws(() => parseConfig({ ...base({}), quint: "^0.35.0" }, "/repo"), /exact version/);
});
