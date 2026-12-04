import assert from "node:assert/strict";
import { test } from "node:test";
import { select, unitsOf } from "../src/coverage.ts";

const variant = (tag: string) => ({ tag, value: { "#tup": [] } });
const step = (action: string, s: Record<string, unknown>) => ({
  "mbt::actionTaken": action,
  "mbt::nondetPicks": { k: { tag: "Some", value: true } },
  s,
});
test("units cover actions, consecutive actions, boolean and variant values, the values an action ran in, and what it changed", () => {
  const units = unitsOf({
    states: [
      step("init", { active: false, phase: variant("Waiting"), now: { "#bigint": "0" }, results: { "#map": [] } }),
      step("open", { active: true, phase: variant("Waiting"), now: { "#bigint": "0" }, results: { "#map": [] } }),
      step("close", {
        active: false,
        phase: { tag: "Closing", value: variant("Returned") },
        now: { "#bigint": "3" },
        results: { "#map": [[{ "#bigint": "0" }, variant("Returned")]] },
      }),
    ],
  });
  assert.deepEqual([...units].sort(), [
    "action close",
    "action init",
    "action open",
    "after init → open",
    "after open → close",
    "change close: s.active true → false",
    "change close: s.phase Waiting → Closing",
    "change open: s.active false → true",
    "state s.active=false",
    "state s.active=true",
    "state s.phase.Closing=Returned",
    "state s.phase=Closing",
    "state s.phase=Waiting",
    "state s.results[*]=Returned",
    "when close: s.active=true",
    "when close: s.phase=Waiting",
    "when open: s.active=false",
    "when open: s.phase=Waiting",
  ]);
});

test("selection takes the trace with the rarest units first and is the same every time", () => {
  const pool = [
    new Set(["a", "b"]),
    new Set(["a", "b"]),
    new Set(["a", "rare"]),
    new Set(["a", "b", "c"]),
  ];
  assert.deepEqual(select(pool, 2), [3, 2]);
  assert.deepEqual(select(pool, 2), [3, 2]);
  assert.deepEqual(select(pool, 10), [3, 2, 0, 1]);
});
