import assert from "node:assert/strict";
import { test } from "node:test";
import { literal } from "../src/model.ts";

test("recorded values are written back as the Quint literals they came from", () => {
  const unit = { "#tup": [] };
  assert.equal(literal(true), "true");
  assert.equal(literal({ "#bigint": "-3" }), "-3");
  assert.equal(literal("a\"b"), '"a\\"b"');
  assert.equal(literal({ tag: "IOS", value: unit }), "IOS");
  assert.equal(literal({ tag: "Closing", value: { tag: "Returned", value: unit } }), "Closing(Returned)");
  assert.equal(literal({ "#tup": [{ "#bigint": "1" }, false] }), "(1, false)");
  assert.equal(literal({ "#set": [{ "#bigint": "1" }, { "#bigint": "2" }] }), "Set(1, 2)");
  assert.equal(literal({ "#map": [[{ "#bigint": "0" }, { tag: "Closed", value: unit }]] }), "Map(0 -> Closed)");
  assert.equal(literal({ id: { "#bigint": "4" }, done: false }), "{ id: 4, done: false }");
  assert.equal(literal([{ "#bigint": "1" }]), "[1]");
});
