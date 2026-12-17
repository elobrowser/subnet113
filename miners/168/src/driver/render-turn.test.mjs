import test from "node:test";
import assert from "node:assert/strict";
import {
  DeferredFrameSessions,
  mainControlQuery,
} from "../../dist/src/element-resolver.js";
import {
  selectOptionInPage,
  clickInPage,
} from "../../dist/src/driver/page-actions.js";
import { RefMap } from "../../dist/src/ref-map.js";
import { NativeOperationGate } from "../../dist/src/native-gate.js";

test("CSS-only query does not reinterpret refs, locators, or XPath", () => {
  for (const selector of [
    "@11",
    'text="Name"',
    "xpath=//select",
    "role:button",
  ]) {
    assert.equal(mainControlQuery(selector), undefined);
  }
  assert.equal(mainControlQuery("css=select"), undefined);
  assert.match(mainControlQuery("select"), /__eloQueryAllOpenShadow/);
});
async function withBridge(run) {
  const old = globalThis.elo;
  try {
    globalThis.elo = { sendCDPMessage() {} };
    await run();
  } finally {
    if (old === undefined) delete globalThis.elo;
    else globalThis.elo = old;
  }
}
async function select(cdp) {
  const frames = new DeferredFrameSessions(async () =>
    assert.fail("unexpected frame lookup"),
  );
  return selectOptionInPage(
    { cdp },
    "main",
    new RefMap(),
    "select",
    [{ label: 'β"\\' }],
    frames,
  );
}
test("a unique native select is resolved and selected by a single renderer call", async () =>
  withBridge(async () => {
    const calls = [];
    const selected = await select(async (method, params, id) => {
      calls.push(method);
      assert.equal(id, "main");
      assert.equal(params.returnByValue, true);
      assert.match(params.expression, /HTMLSelectElement/);
      assert.ok(
        params.expression.includes(JSON.stringify([{ label: 'β"\\' }])),
      );
      return { result: { value: { selected: ["b"] } } };
    });
    assert.deepEqual(selected, ["b"]);
    assert.deepEqual(calls, ["Runtime.evaluate"]);
  }));
test("unknown outcome of a selection never repeats the change", async () =>
  withBridge(async () => {
    for (const r of [
      { result: { value: null } },
      { result: {} },
      new Error("lost reply"),
    ]) {
      let calls = 0;
      await assert.rejects(
        select(async () => {
          calls++;
          if (r instanceof Error) throw r;
          return r;
        }),
        /invalid selection result|lost reply/,
      );
      assert.equal(calls, 1);
    }
  }));
test("an explicit miss delegates to the ordinary select path", async () =>
  withBridge(async () => {
    const calls = [];
    const selected = await select(async (method, params) => {
      calls.push(method);
      if (calls.length === 1) return { result: { value: { miss: true } } };
      if (method === "Runtime.evaluate")
        return {
          result: {
            objectId: "s",
            subtype: "node",
            className: "HTMLSelectElement",
          },
        };
      if (method === "Runtime.callFunctionOn") {
        assert.equal(params.objectId, "s");
        return { result: { value: { selected: ["b"] } } };
      }
      return {};
    });
    assert.deepEqual(selected, ["b"]);
    assert.deepEqual(calls, [
      "Runtime.evaluate",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.releaseObject",
    ]);
  }));
test("a short click budget stays on the synchronous resolver", async () => {
  for (const remaining of [20, 2000]) {
    let probe;
    const services = {
      actionDeadline: remaining,
      now: () => 0,
      async cdp(method, params) {
        probe = params;
        throw Error("stop after first probe");
      },
    };
    await assert.rejects(
      clickInPage(services, "main", new RefMap(), "button"),
      /stop after first probe/,
    );
    assert.equal(
      probe.expression.includes("requestAnimationFrame"),
      remaining === 2000,
    );
    if (remaining === 2000) assert.equal(probe.awaitPromise, true);
  }
});
test("a generic gate cannot report a live foreground observation from a truthy response", async () => {
  const gate = new NativeOperationGate({
    async selectSpace() {
      return true;
    },
    async ensureSession() {
      return "s";
    },
  });
  const target = { spaceId: 1, targetId: "a" };
  await gate.withPage(target, async (ctx) => {
    assert.equal(ctx.activeTargetVerified, undefined);
    await gate.withPage(target, (inner) =>
      assert.equal(inner.activeTargetVerified, undefined),
    );
  });
});
