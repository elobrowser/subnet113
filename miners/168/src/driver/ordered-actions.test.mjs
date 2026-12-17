import test from "node:test";
import assert from "node:assert/strict";
import { watchActionNavigation } from "../../dist/src/driver/action-navigation.js";
import { clickInPage, fillInPage } from "../../dist/src/driver/page-actions.js";
import {
  navigateInPage,
  waitForSelectorInPage,
} from "../../dist/src/driver/page-waits.js";
import { RefMap } from "../../dist/src/ref-map.js";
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
test("a fast native load still requires a matching main loader in the right session", () =>
  withBridge(async () => {
    let listener;
    let trees = 0;
    const services = {
      now: () => 0,
      subscribePageEvents(id, fn) {
        listener = fn;
        return () => (listener = undefined);
      },
      async cdp(method) {
        if (method === "Page.getFrameTree") {
          trees++;
          return { frameTree: { frame: { id: "main", loaderId: "old" } } };
        }
        assert.equal(method, "Page.navigate");
        const frame = { id: "main", loaderId: "new" };
        const emit = (method, params = {}) =>
          listener({ sessionId: "s", method, params });
        emit("Page.frameNavigated", { frame: { ...frame, loaderId: "old" } });
        emit("Page.loadEventFired");
        setImmediate(() => {
          emit("Page.frameNavigated", { frame });
          emit("Page.loadEventFired");
        });
        return { frameId: "main", loaderId: "new" };
      },
    };
    await navigateInPage(services, "s", "https://example.test/", {
      targetId: "main",
      timeoutMs: 2000,
      waitUntil: "load",
    });
    assert.equal(trees, 1);
    assert.equal(listener, undefined);
  }));
test("first CSS match avoids a frame scan only after confirming the window has no children", () =>
  withBridge(async () => {
    let scans = 0;
    for (const hit of [true, false]) {
      let reads = 0;
      const services = {
        now: () => 0,
        cdp: async (method, params) => {
          assert.equal(method, "Runtime.evaluate");
          reads++;
          if (reads === 1) {
            assert.equal(params.awaitPromise, true);
            assert.match(params.expression, /window.length/);
            assert.match(params.expression, /MutationObserver/);
          }
          return { result: { value: reads === 1 && !hit ? null : "visible" } };
        },
      };
      await waitForSelectorInPage(
        services,
        "s",
        new RefMap(),
        "main",
        { timeout: 2000 },
        async () => {
          scans++;
          return new Map();
        },
      );
      assert.equal(scans, hit ? 0 : 1);
    }
  }));
test("navigation cleanup runs once after main commit, never on a child, and does not resolve the load", async () => {
  let emit;
  let clean = 0;
  let done = false;
  const nav = watchActionNavigation("top", (id, f) => {
    emit = (method, params) => f({ method, params });
    return () => {};
  });
  emit("Page.frameRequestedNavigation", { frameId: "top" });
  const pending = nav.settle(() => clean++).then(() => (done = true));
  emit("Page.frameNavigated", { frame: { id: "child", parentId: "top" } });
  assert.equal(clean, 0);
  emit("Page.frameNavigated", { frame: { id: "top" } });
  emit("Page.frameNavigated", { frame: { id: "top" } });
  await Promise.resolve();
  assert.equal(clean, 1);
  assert.equal(done, false);
  emit("Page.loadEventFired");
  await pending;
  nav.dispose();
  assert.equal(done, true);
});
test("same-document navigation cancels temporary cleanup", async () => {
  let emit;
  const nav = watchActionNavigation("top", (id, f) => {
    emit = (method, params) => f({ method, params });
    return () => {};
  });
  emit("Page.frameStartedNavigating", { frameId: "top" });
  const pending = nav.settle(() => assert.fail("old document still alive"));
  emit("Page.navigatedWithinDocument", { frameId: "top" });
  await pending;
  emit("Page.frameNavigated", { frame: { id: "top" } });
  nav.dispose();
});
const nativeNode = (className) => ({
  result: { type: "object", subtype: "node", className, objectId: "original" },
});
for (const allowed of [true, false]) {
  test(
    "offscreen click checks the original node after scrolling, enabled=" +
      allowed,
    () =>
      withBridge(async () => {
        let reads = 0;
        const events = [];
        const gate = Promise.withResolvers();
        const services = {
          clickReady: gate.promise,
          async cdp(m, p) {
            events.push(p.type || m);
            if (m === "Runtime.evaluate") {
              if (!reads++) return nativeNode("HTMLAnchorElement");
              assert.equal(p.includeCommandLineAPI, true);
              return { result: { value: { x: 40, y: 20, directPress: true } } };
            }
            if (m === "DOM.scrollIntoViewIfNeeded")
              assert.equal(p.objectId, "original");
            if (m === "Runtime.callFunctionOn") {
              assert.equal(p.objectId, "original");
              assert.match(p.functionDeclaration, /elementFromPoint/);
              assert.deepEqual(p.arguments, [{ value: 40 }, { value: 20 }]);
              return { result: { value: allowed } };
            }
            return {};
          },
        };
        const pending = clickInPage(services, "s", new RefMap(), "a");
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(events, ["Runtime.evaluate"]);
        gate.resolve();
        if (allowed) await pending;
        else await assert.rejects(pending, /target changed/);
        assert.deepEqual(
          events.filter((e) => e.startsWith("mouse")),
          allowed ? ["mousePressed", "mouseReleased"] : [],
        );
        assert.equal(events.at(-1), "Runtime.releaseObject");
      }),
  );
}
for (const mode of ["early", "exact", "failed"]) {
  test("ordered fill verification preserves one insertion, " + mode, () =>
    withBridge(async () => {
      let writes = 0,
        reads = 0;
      const input = Promise.withResolvers();
      const services = {
        async cdp(method, p) {
          if (method === "Runtime.evaluate")
            return nativeNode("HTMLInputElement");
          if (method === "Input.insertText") {
            writes++;
            return input.promise;
          }
          if (method === "Runtime.callFunctionOn") {
            if (p.functionDeclaration.includes("confirmFocusedField"))
              return {
                result: {
                  value: {
                    status: "needsinput",
                    kind: "input",
                    before: "",
                    cursorPoint: { x: 1, y: 2 },
                  },
                },
              };
            assert.match(p.functionDeclaration, /readFilledValue/);
            reads++;
            return {
              result: {
                value: {
                  actual: reads === 1 && mode === "early" ? "" : "abc",
                  type: "text",
                },
              },
            };
          }
          return {};
        },
      };
      const pending = fillInPage(services, "s", new RefMap(), "input", "abc");
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(writes, 1);
      assert.equal(reads, 1);
      if (mode === "failed") {
        input.reject(Error("lost input reply"));
        await assert.rejects(pending, /lost input reply/);
      } else {
        input.resolve();
        await pending;
      }
      assert.equal(writes, 1);
      assert.equal(reads, mode === "early" ? 2 : 1);
    }),
  );
}
test("an early geometry reply never authorizes pressing before the scroll acknowledgement", () =>
  withBridge(async () => {
    const seen = [];
    const scroll = Promise.withResolvers();
    const services = {
      async cdp(method, params) {
        seen.push(params.type || method);
        if (method === "Runtime.evaluate") {
          if (seen.length === 1) return nativeNode("HTMLAnchorElement");
          return { result: { value: { x: 40, y: 20, directPress: true } } };
        }
        if (method === "DOM.scrollIntoViewIfNeeded") {
          assert.equal(params.objectId, "original");
          return scroll.promise;
        }
        if (method === "Runtime.callFunctionOn") {
          assert.equal(params.objectId, "original");
          assert.match(params.functionDeclaration, /getClientRects/);
          assert.match(params.functionDeclaration, /elementFromPoint/);
          assert.deepEqual(params.arguments, [{ value: 40 }, { value: 20 }]);
          return { result: { value: true } };
        }
        return {};
      },
    };
    const pending = clickInPage(services, "s", new RefMap(), "a");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [
      "Runtime.evaluate",
      "DOM.scrollIntoViewIfNeeded",
      "Runtime.evaluate",
    ]);
    scroll.resolve({});
    await pending;
    assert.deepEqual(seen.slice(3), [
      "Runtime.callFunctionOn",
      "mousePressed",
      "mouseReleased",
      "Runtime.releaseObject",
    ]);
  }));
