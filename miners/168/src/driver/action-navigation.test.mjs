import test from "node:test";
import assert from "node:assert/strict";
import { watchActionNavigation } from "../../dist/src/driver/action-navigation.js";
import { resolveElementObjectId } from "../../dist/src/element-resolver.js";
import { RefMap } from "../../dist/src/ref-map.js";
import { compactSnapshotContent } from "../../dist/src/snapshot-result.js";
import { clickInPage } from "../../dist/src/driver/page-actions.js";

function fixture() {
  let listener;
  const watch = watchActionNavigation("main", (target, callback) => {
    assert.equal(target, "main");
    listener = callback;
    return () => {
      listener = undefined;
    };
  });
  const emit = (method, params = {}) => listener?.({ method, params });
  return { watch, emit };
}

test("navigation settle only accepts a load after the main frame commits", async () => {
  const { watch, emit } = fixture();
  emit("Page.frameRequestedNavigation", {
    frameId: "main",
    disposition: "currentTab",
  });
  let done = false;
  const pending = watch.settle().then(() => {
    done = true;
  });
  emit("Page.frameNavigated", { frame: { id: "child", parentId: "main" } });
  emit("Page.loadEventFired");
  await Promise.resolve();
  assert.equal(watch.replaced(), false);
  assert.equal(done, false);
  emit("Page.frameNavigated", { frame: { id: "main" } });
  assert.equal(watch.replaced(), true);
  emit("Page.loadEventFired");
  await pending;
  assert.equal(done, true);
  watch.dispose();
});

test("cancelled and same-document navigations retain the original document", async () => {
  for (const method of [
    "Page.frameStoppedLoading",
    "Page.navigatedWithinDocument",
  ]) {
    const { watch, emit } = fixture();
    emit("Page.frameStartedNavigating", { frameId: "main" });
    const pending = watch.settle();
    emit(method, { frameId: "main" });
    await pending;
    assert.equal(watch.replaced(), false);
    watch.dispose();
    emit("Page.frameNavigated", { frame: { id: "main" } });
    assert.equal(watch.replaced(), false);
  }
});

test("a missing navigation event has a bounded wait", async () => {
  const { watch, emit } = fixture();
  emit("Page.frameRequestedNavigation", { frameId: "main" });
  await watch.settle();
  assert.equal(watch.replaced(), false);
  watch.dispose();
});

test("ordinary input uses one strict DOM query and a native field handle", async () => {
  const calls = [];
  const cdp = {
    async sendRaw(method, params) {
      calls.push(method);
      assert.equal(params.returnByValue, false);
      assert.match(params.expression, /nodes.length === 1/);
      assert.match(params.expression, /isActionTargetDisabled/);
      return {
        result: {
          type: "object",
          subtype: "node",
          className: "HTMLInputElement",
          objectId: "control",
        },
      };
    },
  };
  const resolved = await resolveElementObjectId(
    cdp,
    "s",
    new RefMap(),
    "input",
    new Map(),
    { strict: true, actionability: "enabled" },
  );
  assert.deepEqual(calls, ["Runtime.evaluate"]);
  assert.deepEqual(resolved, {
    sessionId: "s",
    objectId: "control",
    nativeField: true,
  });
});

test("snapshot compaction removes only identical unreferenced leaf text", () => {
  const page = [
    "root",
    '  link "North" [ref=21]',
    '    text "North"',
    '  button "Go" [ref=22]',
    '    text "Go" [ref=23]',
    '  heading "Current"',
    '    text "Current status"',
    '  button "Open" [ref=24]',
    '    text "Open"',
    '      text "Submenu"',
  ];
  const expected = page.filter((_, index) => index !== 2).join("\r\n");
  assert.equal(compactSnapshotContent(page.join("\r\n")), expected);
  assert.equal(compactSnapshotContent(expected), expected);
});

test("a static direct press keeps both native events and the final pointer check", async () => {
  for (const blocked of [true, false]) {
    const calls = [];
    const services = {
      async cdp(method, params) {
        if (method === "Runtime.evaluate")
          return { result: { objectId: "native", subtype: "node" } };
        if (method === "Runtime.callFunctionOn") {
          if (params.functionDeclaration.includes("directPressSafe"))
            return { result: { value: { x: 10, y: 15, directPress: true } } };
          assert.match(
            params.functionDeclaration,
            /interceptingElementAtPoint/,
          );
          calls.push("recheck");
          return {
            result: { value: blocked ? { error: "blocked" } : { ok: true } },
          };
        }
        if (method === "Input.dispatchMouseEvent") calls.push(params.type);
        return {};
      },
      async showAgentMousePosition() {},
      async showAgentTaskState() {},
    };
    const click = clickInPage(services, "main", new RefMap(), "button");
    if (blocked) await assert.rejects(click, /blocked/);
    else await click;
    assert.deepEqual(
      calls,
      blocked ? ["recheck"] : ["recheck", "mousePressed", "mouseReleased"],
    );
  }
});
