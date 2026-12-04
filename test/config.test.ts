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
  assert.equal(c.requireObservations, false);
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
