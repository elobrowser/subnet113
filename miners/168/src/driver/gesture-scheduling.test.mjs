import test from "node:test";
import assert from "node:assert/strict";
import { clickInPage } from "../../dist/src/driver/page-actions.js";
import { RefMap } from "../../dist/src/ref-map.js";
import { navigateInPage } from "../../dist/src/driver/page-waits.js";
import { NativeOperationGate } from "../../dist/src/native-gate.js";

function fixture() {
  const history = [];
  const gate = Promise.withResolvers();
  let permitted = true;
  const services = {
    clickReady: gate.promise,
    async cdp(method, params) {
      history.push(params.type || method);
      if (method === "Runtime.evaluate") {
        return {
          result: {
            type: "object",
            objectId: "sample",
            preview: {
              properties: [
                { name: "x", type: "number", value: "12" },
                { name: "y", type: "number", value: "24" },
                { name: "staticGesture", type: "boolean", value: "false" },
                { name: "valid", type: "function" },
              ],
            },
          },
        };
      }
      if (method === "Runtime.callFunctionOn")
        return { result: { value: permitted } };
      return {};
    },
    async showAgentMousePosition() {},
    async showAgentTaskState() {},
  };
  return {
    history,
    gate,
    services,
    block: () => {
      permitted = false;
    },
    start: () => clickInPage(services, "main", new RefMap(), "button"),
  };
}
const turn = () => new Promise((r) => setImmediate(r));
test("guard must finish before the first pointer event", async () => {
  const x = fixture();
  const pending = x.start();
  await turn();
  assert.deepEqual(x.history, ["Runtime.evaluate"]);
  x.gate.resolve();
  await pending;
  assert.deepEqual(x.history, [
    "Runtime.evaluate",
    "mouseMoved",
    "Runtime.callFunctionOn",
    "mousePressed",
    "mouseReleased",
    "Runtime.releaseObject",
  ]);
});
test("failed interception releases the handle without input", async () => {
  const x = fixture();
  const pending = x.start();
  await turn();
  x.gate.reject(new Error("guard failed"));
  await assert.rejects(pending, /guard failed/);
  assert.deepEqual(x.history, ["Runtime.evaluate", "Runtime.releaseObject"]);
});
test("a post-hover obstruction prevents both button events", async () => {
  const x = fixture();
  x.block();
  x.gate.resolve();
  await assert.rejects(x.start(), /changed/);
  assert(
    !x.history.includes("mousePressed") && !x.history.includes("mouseReleased"),
  );
});
test("a button error cannot leave a release outstanding", async () => {
  const x = fixture();
  x.gate.resolve();
  const cdp = x.services.cdp;
  const release = Promise.withResolvers();
  x.services.cdp = async (m, p) => {
    const result = await cdp(m, p);
    if (p.type === "mousePressed") throw Error("down failed");
    if (p.type === "mouseReleased") await release.promise;
    return result;
  };
  const pending = x.start();
  await turn();
  assert.equal(x.history.at(-1), "mouseReleased");
  release.resolve();
  await assert.rejects(pending, /down failed/);
  assert.equal(x.history.at(-1), "Runtime.releaseObject");
});
test("ordinary space operations never reuse the previous page selection", async () => {
  const ids = [];
  const gate = new NativeOperationGate({
    async selectSpace(space, target) {
      ids.push([space, target]);
    },
    async ensureSession() {
      return "s";
    },
  });
  await gate.withPage({ spaceId: 1, targetId: "p1" }, () => {});
  await gate.withPage({ spaceId: 1, targetId: "p2" }, () => {});
  await gate.withSpace(1, () => {});
  await gate.withPage({ spaceId: 2, targetId: "p3" }, () => {});
  assert.deepEqual(ids, [
    [1, "p1"],
    [1, "p2"],
    [1, undefined],
    [2, "p3"],
  ]);
});
test("an early matching commit eliminates only the redundant tree probe", async () => {
  for (const foreign of [true, false]) {
    let listener,
      trees = 0,
      probes = 0;
    const frame = { id: "target", loaderId: "next" };
    const services = {
      now: () => 0,
      subscribePageEvents(id, fn) {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      cdp: async (method) => {
        if (method === "Page.getFrameTree") {
          trees++;
          return { frameTree: { frame } };
        }
        if (method === "Page.navigate") {
          const sessionId = foreign ? "other" : "s";
          listener({
            sessionId,
            method: "Page.frameNavigated",
            params: { frame },
          });
          listener({ sessionId, method: "Page.loadEventFired", params: {} });
          return { frameId: "target", loaderId: "next" };
        }
        assert.equal(method, "Runtime.evaluate");
        probes++;
        return { result: { value: "complete" } };
      },
    };
    await navigateInPage(services, "s", "https://example.test/", {
      targetId: "target",
      timeoutMs: 1000,
      waitUntil: "load",
    });
    assert.equal(trees, foreign ? 2 : 1);
    assert.equal(probes, foreign ? 1 : 0);
    assert.equal(listener, undefined);
  }
});
