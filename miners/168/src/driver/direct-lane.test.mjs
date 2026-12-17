import test from "node:test";
import assert from "node:assert/strict";
import { DIRECT_LANE, readDirectClick } from "../../dist/src/driver/direct-lane.js";

test("a direct click is a point with a known outcome", () => {
  assert.deepEqual(readDirectClick({ x: 3, y: 4.5, leaving: true }), { x: 3, y: 4.5, leaving: true });
  assert.deepEqual(readDirectClick({ x: 0, y: 0, leaving: false, extra: 1 }), { x: 0, y: 0, leaving: false });
});

test("a decline is told apart from an answer that proves nothing", () => {
  assert.equal(readDirectClick(null), null);
  for (const value of [undefined, {}, { unsure: true }, { x: 1, y: 2 }, { x: 1, y: 2, leaving: true, unsure: true },
    { x: "1", y: 2, leaving: true }, { x: 1, y: Infinity, leaving: false }, "activated", 7])
    assert.equal(readDirectClick(value), undefined);
});

test("the renderer half is one fixed text", () => {
  // The renderer keeps compiled code by its exact text. Nothing about a
  // call, not even its selector, may ever be written into the program.
  assert.equal(typeof DIRECT_LANE, "string");
  assert.ok(!DIRECT_LANE.includes("${"));
  assert.ok(DIRECT_LANE.startsWith("(inspect, queryAll) => {"));
});
