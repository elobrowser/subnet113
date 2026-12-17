import test from "node:test";
import assert from "node:assert/strict";
import { watchActionNavigation } from "../../dist/src/driver/action-navigation.js";

function fixture() {
  let listener;
  const watch = watchActionNavigation("top", (_, callback) => {
    listener = callback;
    return () => { listener = undefined; };
  });
  return {
    watch,
    request: () => listener({ method: "Page.frameRequestedNavigation", params: { frameId: "top" } }),
    commit: () => listener({ method: "Page.frameNavigated", params: { frame: { id: "top" } } }),
    load: () => listener({ method: "Page.loadEventFired" }),
  };
}

test("a navigation starting during chooser cleanup is still observed", async () => {
  const { watch, request, commit, load } = fixture();
  const cleanup = Promise.withResolvers();
  let finished = false, calls = 0;
  const release = () => { ++calls; return cleanup.promise; };
  const pending = watch.settle(release, release).then(() => { finished = true; });
  assert.equal(calls, 1);
  request();
  cleanup.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  commit();
  assert.equal(calls, 1);
  load();
  await pending;
  assert.equal(finished, true);
  watch.dispose();
});

test("an already pending navigation retains the guard until commit", async () => {
  const { watch, request, commit, load } = fixture();
  let calls = 0;
  const release = () => { ++calls; };
  request();
  const pending = watch.settle(release, release);
  assert.equal(calls, 0);
  commit();
  assert.equal(calls, 1);
  load();
  await pending;
  watch.dispose();
});
