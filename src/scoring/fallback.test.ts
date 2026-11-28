import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PARAMS, weights } from "./scoring.ts";

test("with no title holder the whole miner reward goes to the uid given as the fallback (the baseline miner)", () => {
  assert.deepEqual([...weights({ leader: null, previous: null }, 126, 0, DEFAULT_PARAMS)], [[126, 1]]);
});
