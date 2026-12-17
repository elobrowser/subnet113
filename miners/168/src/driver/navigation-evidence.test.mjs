import test from "node:test";
import assert from "node:assert/strict";
import {
  browserCdp,
  disposeBrowserRuntime,
  ensureSession,
  subscribePageEvents,
  takeLoadedMainFrame,
} from "../../dist/src/browser-runtime.js";
import { navigateInPage } from "../../dist/src/driver/page-waits.js";

async function withTarget(run) {
  const prior = globalThis.elo;
  const calls = [];
  let page = 0;
  const fixed = "session";
  const send = (method, params = {}, sessionId = fixed) =>
    runtime.onCDPMessage(JSON.stringify({ method, params, sessionId }));
  const commit = (loaderId = "loader", type = "Navigation") =>
    send("Page.frameNavigated", { frame: { id: "top", loaderId }, type });
  const load = (loaderId) => {
    commit(loaderId);
    send("Page.domContentEventFired");
    send("Page.loadEventFired");
  };
  const runtime = {
    sendCDPMessage(payload) {
      const { id, method } = JSON.parse(payload);
      calls.push(method);
      const result =
        method === "Target.attachToTarget"
          ? { sessionId: fixed }
          : method === "Page.navigate"
            ? { frameId: "top", loaderId: String(++page) }
            : method === "Page.getFrameTree"
              ? { frameTree: { frame: { id: "top", loaderId: String(page) } } }
              : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id, result }));
        if (method === "Page.navigate") load(result.loaderId);
      });
    },
  };
  globalThis.elo = runtime;
  try {
    const sessionId = await ensureSession("top");
    await run({
      calls,
      send,
      commit,
      load,
      runtime,
      sessionId,
    });
  } finally {
    disposeBrowserRuntime(runtime);
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}

test("only a completed current-session main document can seed one diagnostic read", async () => {
  await withTarget(async ({ commit, send, sessionId }) => {
    commit();
    send("Page.loadEventFired", {}, "another");
    assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
    send("Page.loadEventFired");
    assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
    send("Page.domContentEventFired");
    send("Page.loadEventFired");
    assert.equal(takeLoadedMainFrame("another", "top"), undefined);
    assert.equal(takeLoadedMainFrame(sessionId, "another"), undefined);
    assert.deepEqual(takeLoadedMainFrame(sessionId, "top"), {
      id: "top",
      loaderId: "loader",
    });
    assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
    commit("prior", "BackForwardCacheRestore");
    send("Page.loadEventFired");
    assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
  });
});

test("intervening navigation and Page.disable invalidate previous-frame information", async () => {
  await withTarget(async ({ load, send, sessionId }) => {
    for (const method of [
      "Page.frameStartedNavigating",
      "Page.frameDetached",
      "Page.frameRequestedNavigation",
      "Page.frameScheduledNavigation",
      "Page.frameStartedLoading",
      "Runtime.executionContextsCleared",
      "Page.navigatedWithinDocument",
    ]) {
      load();
      send(method, { frameId: "top" });
      assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
    }
    load();
    send("Page.frameNavigated", { frame: { id: "different" } });
    assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
    load();
    await browserCdp("Page.disable", {}, sessionId);
    assert.equal(takeLoadedMainFrame(sessionId, "top"), undefined);
  });
});

test("consecutive normal navigations share only the previous-frame identity", async () => {
  await withTarget(async ({ calls, sessionId }) => {
    const services = {
      cdp: browserCdp,
      subscribePageEvents,
      now: () => performance.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    };
    const navigate = () =>
      navigateInPage(services, sessionId, "https://www.example.test/", {
        targetId: "top",
        timeoutMs: 2000,
        waitUntil: "load",
      });
    calls.length = 0;
    await navigate();
    await navigate();
    assert.deepEqual(calls, [
      "Page.getFrameTree",
      "Page.navigate",
      "Page.navigate",
    ]);
    assert.deepEqual(takeLoadedMainFrame(sessionId, "top"), {
      id: "top",
      loaderId: "2",
    });
  });
});
