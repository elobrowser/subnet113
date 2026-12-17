import test from "node:test";
import assert from "node:assert/strict";
import { clickInPage } from "../../dist/src/driver/page-actions.js";
import { RefMap } from "../../dist/src/ref-map.js";
test("presentation wait only uses a generous native mouse budget", async () => {
  const old = globalThis.elo;
  globalThis.elo = { sendCDPMessage() {} };
  try {
    for (const budget of [180, 3000]) {
      let sampled = false;
      const services = {
        now: () => 0,
        actionDeadline: budget,
        async cdp(method, params) {
          assert.equal(method, "Runtime.evaluate");
          assert.match(params.expression, /first-paint/);
          assert.match(params.expression, /buffered:true/);
          assert.equal(params.expression.endsWith(",true)"), budget === 3000);
          sampled = true;
          throw new Error("stop after inspection");
        },
      };
      await assert.rejects(
        clickInPage(services, "s", new RefMap(), "input"),
        /stop after inspection/,
      );
      assert.equal(sampled, true);
    }
  } finally {
    if (old === undefined) delete globalThis.elo;
    else globalThis.elo = old;
  }
});
