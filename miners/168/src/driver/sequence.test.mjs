import test from "node:test";
import assert from "node:assert/strict";
import { watchDocumentLoad } from "../../dist/src/driver/page-waits.js";
import { createTaskSpaceHandle } from "../../dist/src/page-model.js";
import {
  DeferredFrameSessions,
  resolveElementObjectId,
} from "../../dist/src/element-resolver.js";
function navigation() {
  let listener;
  const watch = watchDocumentLoad((fn) => {
    listener = fn;
    return () => {
      listener = undefined;
    };
  }, "s");
  return {
    watch,
    emit: (method, params = {}, sessionId = "s") =>
      listener?.({ method, params, sessionId }),
  };
}
const expected = { frameId: "top", loaderId: "next" };
test("load before the navigate reply still requires the correct session and loader", async () => {
  const { watch, emit } = navigation();
  emit("Page.frameNavigated", { frame: { id: "top", loaderId: "old" } });
  emit("Page.loadEventFired");
  assert.equal(await watch.matches(expected, 2), false);
  emit("Page.frameNavigated", { frame: { id: "top", loaderId: "next" } });
  emit("Page.loadEventFired", {}, "foreign");
  assert.equal(await watch.matches(expected, 2), false);
  emit("Page.loadEventFired");
  assert.equal(await watch.matches(expected, 2), true);
  emit("Page.frameStartedNavigating", { frameId: "top" });
  assert.equal(await watch.matches(expected, 2), false);
  watch.dispose();
});
test("a child load or missing loader never suffices", async () => {
  const { watch, emit } = navigation();
  emit("Page.frameNavigated", {
    frame: { id: "child", parentId: "top", loaderId: "next" },
  });
  emit("Page.loadEventFired");
  assert.equal(await watch.matches(expected, 2), false);
  assert.equal(await watch.matches({ frameId: "top" }, 2), false);
  watch.dispose();
});
test("a unique main field requires no frame enumeration", async () => {
  let discoveries = 0;
  const frames = new DeferredFrameSessions(async () => {
    discoveries++;
    return new Map();
  });
  const cdp = {
    async sendRaw() {
      return {
        result: {
          type: "object",
          subtype: "node",
          className: "HTMLInputElement",
          objectId: "field",
        },
      };
    },
  };
  const field = await resolveElementObjectId(
    cdp,
    "s",
    new Map(),
    "input",
    frames,
    { strict: true, actionability: "enabled" },
  );
  assert.equal(field.objectId, "field");
  assert.equal(discoveries, 0);
});
test("frame discovery errors propagate on a main-document miss", async () => {
  const frames = new DeferredFrameSessions(async () => {
    throw new Error("session lost during discovery");
  });
  const cdp = {
    async sendRaw() {
      return { result: { type: "object", subtype: "null", value: null } };
    },
  };
  await assert.rejects(
    resolveElementObjectId(cdp, "s", new Map(), "input", frames, {
      strict: true,
      actionability: "enabled",
    }),
    /lost during discovery/,
  );
});
function mockPage() {
  const p = createTaskSpaceHandle({
    id: 55,
    name: "steps",
    ownership: "agent",
  }).page("p1");
  const calls = [];
  p.fill = async (target, value) => {
    calls.push([target, value]);
    return {};
  };
  p.click = async (target) => {
    calls.push(target);
    return {};
  };
  p.snapshot = async () => {
    calls.push("read");
    return "content";
  };
  return { p, calls };
}
test("a malformed late step cannot cause earlier input", async () => {
  const { p, calls } = mockPage();
  for (const bad of [
    0,
    null,
    [1, 5],
    [2, { label: 4 }],
    [],
    [4, { other: true }],
  ])
    await assert.rejects(p.act(2, bad), TypeError);
  assert.deepEqual(calls, []);
});
test("a sequence preserves order and returns just one final snapshot", async () => {
  const { p, calls } = mockPage();
  assert.equal(await p.act([3, "A"], [".name", "中文"], 7), "content");
  assert.deepEqual(calls, [["@3", "A"], [".name", "中文"], "@7", "read"]);
});
test("never repeat a step or continue past a receipt or error", async () => {
  for (const receipt of [
    { dialog: { type: "alert" } },
    { popups: [{ label: "p2" }] },
  ]) {
    const { p, calls } = mockPage();
    p.click = async (target) => {
      calls.push(target);
      return receipt;
    };
    assert.deepEqual(await p.act([1, "ok"], 2, 3), {
      ...receipt,
      attempted: 2,
    });
    assert.deepEqual(calls, [["@1", "ok"], "@2"]);
  }
  const { p, calls } = mockPage();
  p.click = async (target) => {
    calls.push(target);
    throw new Error("stale");
  };
  await assert.rejects(p.act(1, 2), /stale/);
  assert.deepEqual(calls, ["@1"]);
});

test("the correct load wakes a pending backoff before the next polling turn", async () => {
  const { watch, emit } = navigation();
  const waiting = watch.matches(expected, 1000);
  emit("Page.frameNavigated", { frame: { id: "top", loaderId: "next" } });
  emit("Page.loadEventFired");
  assert.equal(await waiting, true);
  assert.equal(await watch.matches(expected, 0), true);
  watch.dispose();
});
