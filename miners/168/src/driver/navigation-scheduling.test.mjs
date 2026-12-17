import test from "node:test";
import assert from "node:assert/strict";
import {
  watchNavigationFrames,
  waitForLoadStateInPage,
} from "../../dist/src/driver/page-waits.js";

function fixture(read) {
  let listener;
  const calls = [];
  const watch = watchNavigationFrames(
    (cb) => {
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
    "s",
    "top",
    async (loader) => {
      calls.push(loader);
      return read(loader);
    },
  );
  const send = (method, params = {}, sessionId = "s") =>
    listener?.({ method, params, sessionId });
  const commit = (loaderId = "first", type = "Navigation") =>
    send("Page.frameNavigated", { frame: { id: "top", loaderId }, type });
  const ready = () => {
    send("Page.domContentEventFired");
    send("Page.loadEventFired");
  };
  return { watch, calls, send, commit, ready };
}

test("a fresh frame-tree read overlaps the load but cannot satisfy it alone", async () => {
  const { watch, send, commit, ready, calls } = fixture(() => true);
  commit();
  assert.deepEqual(calls, ["first"]);
  assert.equal(await watch.singleFrame(), false);
  send("Page.loadEventFired");
  assert.equal(await watch.singleFrame(), false);
  ready();
  send("Page.frameAttached", {}, "another session");
  assert.equal(await watch.singleFrame(), true);
  watch.dispose();
  commit("later");
  assert.deepEqual(calls, ["first"]);
});

test("late child frames and subsequent navigations invalidate a pending frame-tree read", async () => {
  for (const [method, params] of [
    ["Page.frameAttached", { frameId: "child" }],
    ["Page.frameDetached", { frameId: "child" }],
    ["Page.frameStartedNavigating", { frameId: "top" }],
    ["Target.attachedToTarget", { targetInfo: { type: "iframe" } }],
    ["Page.frameNavigated", { frame: { id: "child", parentId: "top" } }],
  ]) {
    const { promise, resolve } = Promise.withResolvers();
    const { watch, send, commit, ready } = fixture(() => promise);
    commit();
    ready();
    const pending = watch.singleFrame();
    send(method, params);
    resolve(true);
    assert.equal(await pending, false, method);
    watch.dispose();
  }
});

test("frame-tree failures, restored pages and missing loader IDs force a fresh check", async () => {
  const { watch, commit, ready, calls } = fixture((loader) => {
    if (loader === "error") throw Error("context was destroyed");
    return loader === "valid";
  });
  for (const [id, type] of [
    ["valid", "BackForwardCacheRestore"],
    ["", "Navigation"],
    ["error", "Navigation"],
    ["multiple", "Navigation"],
  ]) {
    commit(id, type);
    ready();
    assert.equal(await watch.singleFrame(), false);
  }
  assert.deepEqual(calls, ["error", "multiple"]);
  commit("valid");
  ready();
  assert.equal(await watch.singleFrame(), true);
  watch.dispose();
});

test("network idle wakes on the quiet deadline, rechecks children and restarts on activity", async () => {
  let now = 0;
  let observed = 0;
  const waits = [];
  await waitForLoadStateInPage(
    {
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      pageNetworkSessions: async () =>
        now < 20 ? ["main"] : ["main", "child"],
      ensureNetworkTracking: async () => {},
      networkActivity: (sessions) => {
        observed++;
        if (now < 20) return { tracking: true, inflight: 0, lastActivityAt: 0 };
        assert.deepEqual(sessions, ["main", "child"]);
        return {
          tracking: true,
          inflight: now === 20 ? 1 : 0,
          lastActivityAt: 35,
        };
      },
    },
    "main",
    "networkidle",
    { timeout: 130, idleMs: 41 },
  );
  assert.equal(now, 76);
  assert.deepEqual(waits, [20, 20, 20, 16]);
  assert.equal(observed, 5);
});
