import test from "node:test";
import assert from "node:assert/strict";
import { clickInPage } from "../../dist/src/driver/page-actions.js";
import { RefMap } from "../../dist/src/ref-map.js";
import { DeferredFrameSessions } from "../../dist/src/element-resolver.js";

async function simulate(outcome) {
  const prior = globalThis.elo;
  globalThis.elo = { sendCDPMessage() {} };
  try {
    let calls = 0,
      markers = 0,
      checked = 0;
    const ready = Promise.withResolvers();
    let now = 0;
    const services = {
      now: () => now,
      actionDeadline: 1000,
      clickReady: ready.promise,
      markPossibleInput: () => {
        markers++;
      },
      onChooserChecked: () => {
        checked++;
      },
      async showAgentMousePosition() {},
      async showAgentTaskState() {},
      async cdp(method, params, id) {
        ++calls;
        assert.equal(method, "Runtime.evaluate");
        assert.equal(id, "main");
        assert.equal(params.includeCommandLineAPI, true);
        assert.match(params.expression, /destination\(\)!==href/);
        if (outcome === "lost") throw Error("No target with given id");
        if (outcome === "unknown") return { result: {} };
        if (outcome === "contradictory")
          return {
            result: { type: "string", value: "confirmed:12,14" },
            exceptionDetails: { text: "page changed" },
          };
        if (outcome === "exception")
          return { exceptionDetails: { text: "page changed" } };
        return { result: { type: "string", value: outcome } };
      },
    };
    const pending = clickInPage(
      services,
      "main",
      new RefMap(),
      "a",
      {},
      0,
      new DeferredFrameSessions(async () => assert.fail("should not retarget")),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 0);
    if (outcome === "expired") now = 1200;
    if (outcome === "blocked")
      ready.reject(Error("could not arm interception"));
    else ready.resolve(true);
    if (
      outcome === "blocked" ||
      [
        "lost",
        "changed",
        "unknown",
        "exception",
        "expired",
        "contradictory",
      ].includes(outcome)
    )
      await assert.rejects(
        pending,
        /could not arm|No target|could not confirm|timed out/,
      );
    else await pending;
    assert.equal(calls, ["blocked", "expired"].includes(outcome) ? 0 : 1);
    assert.equal(markers, calls);
    assert.equal(checked, outcome.startsWith("confirmed:") ? 1 : 0);
  } finally {
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}
for (const outcome of [
  "blocked",
  "expired",
  "contradictory",
  "lost",
  "unknown",
  "exception",
  "changed",
  "activated:8,7",
  "confirmed:8,7",
])
  test(
    "one-step navigation preserves guard and single delivery for " + outcome,
    () => simulate(outcome),
  );
