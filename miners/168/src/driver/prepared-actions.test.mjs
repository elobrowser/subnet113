import { parse } from "acorn";
import test from "node:test";
import assert from "node:assert/strict";
import {
  disposeBrowserRuntime,
  ensureSession,
} from "../../dist/src/browser-runtime.js";
import { waitForSelectorInPage } from "../../dist/src/driver/page-waits.js";
import { clickInPage } from "../../dist/src/driver/page-actions.js";
import {
  DeferredFrameSessions,
  preparedActionSource,
} from "../../dist/src/element-resolver.js";
import { RefMap } from "../../dist/src/ref-map.js";
import {
  ALL_ACTIONS,
  FILL,
  LANE,
  PREPARED_CLICK,
  preparedAction,
  preparedClickCall,
  tryStaticFill,
  warmDuringWait,
} from "../../dist/src/driver/static-fields.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const handle = (objectId) => ({ result: { type: "function", objectId } });
async function withBridge(run) {
  const prior = globalThis.elo;
  const sessionId = "session",
    target = "page";
  const runtime = {
    sendCDPMessage(payload) {
      const { id, method } = JSON.parse(payload);
      const result = method === "Target.attachToTarget" ? { sessionId } : {};
      queueMicrotask(() =>
        runtime.onCDPMessage(JSON.stringify({ id, result })),
      );
    },
  };
  globalThis.elo = runtime;
  try {
    assert.equal(await ensureSession(target), sessionId);
    const navigate = () =>
      runtime.onCDPMessage(
        JSON.stringify({
          sessionId,
          method: "Page.frameNavigated",
          params: { frame: { id: target } },
        }),
      );
    navigate();
    await run({ sessionId, navigate });
  } finally {
    disposeBrowserRuntime(runtime);
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}

test("a slow CSS wait prepares fixed source once, without an input or DOM handle", () =>
  withBridge(async ({ sessionId, navigate }) => {
    const selector = "input[name=example]";
    const payload = "private content";
    const seen = [];
    let edits = 0,
      allowClick = false;
    const service = {
      now: () => performance.now(),
      async cdp(method, params, id) {
        assert.equal(id, sessionId);
        if (method === "Runtime.evaluate") {
          if (params.awaitPromise) {
            seen.push("wait");
            await delay(28);
            return handle("cold-edit-handle");
          }
          assert.equal(params.includeCommandLineAPI, true);
          assert.equal(params.returnByValue, false);
          assert.equal(params.expression, preparedActionSource());
          assert.ok(!params.expression.includes(selector));
          assert.ok(!params.expression.includes(payload));
          parse(params.expression, { ecmaVersion: "latest" });
          seen.push("warm");
          return handle("shared");
        }
        if (method === "Runtime.releaseObject") {
          assert.equal(params.objectId, "cold-edit-handle");
          seen.push("discard");
          return {};
        }
        assert.equal(method, "Runtime.callFunctionOn");
        assert.equal(params.objectId, "shared");
        if (params.functionDeclaration === PREPARED_CLICK) {
          assert.equal(allowClick, true);
          assert.equal(params.arguments[0].value, "a[href]");
          seen.push("click");
          return { result: { type: "string", value: "confirmed:9,10" } };
        }
        assert.deepEqual(params.arguments, [
          { value: selector },
          { value: payload },
        ]);
        assert.ok(!params.functionDeclaration.includes(payload));
        seen.push("edit");
        return { result: { value: { x: 1, y: 2 } } };
      },
      markPossibleInput() {
        ++edits;
      },
      onFillVerified() {},
      async showAgentMousePosition() {},
      async showAgentTaskState() {},
    };
    await waitForSelectorInPage(
      service,
      sessionId,
      new RefMap(),
      selector,
      {},
      async () => assert.fail("no child frame"),
    );
    assert.deepEqual(seen, ["wait", "warm", "discard"]);
    assert.equal(edits, 0);
    assert.equal(
      warmDuringWait(service, sessionId, preparedActionSource),
      undefined,
    );
    assert.deepEqual(
      await tryStaticFill(service, sessionId, selector, payload),
      { x: 1, y: 2 },
    );
    assert.deepEqual(seen, ["wait", "warm", "discard", "edit"]);
    assert.equal(edits, 1);
    // What a document is given on commit serves fields and the direct lane.
    // A pointer click is not in it and brings its own program.
    assert.equal(preparedAction(sessionId, FILL), "shared");
    assert.equal(preparedAction(sessionId, LANE), "shared");
    assert.equal(preparedAction(sessionId), undefined);
    assert.equal(allowClick, false);
    navigate();
    assert.equal(preparedAction(sessionId), undefined);
  }));

test("an immediate match cancels speculative work, a stale reply cannot be reused", () =>
  withBridge(async ({ sessionId, navigate }) => {
    const calls = [];
    const service = {
      now: () => performance.now(),
      async cdp(method, params) {
        calls.push(method);
        if (params.awaitPromise) return handle("fast");
        navigate();
        return handle("stale");
      },
    };
    await waitForSelectorInPage(
      service,
      sessionId,
      new RefMap(),
      "a",
      {},
      async () => assert.fail("no child frame"),
    );
    await delay(16);
    assert.deepEqual(calls, ["Runtime.evaluate"]);
    assert.equal(preparedAction(sessionId), undefined);
    warmDuringWait(service, sessionId, preparedActionSource);
    await delay(16);
    assert.equal(calls.length, 2);
    assert.equal(preparedAction(sessionId), undefined);
  }));

test("a missing warm reply is harmless and a lost click response is never replayed", () =>
  withBridge(async ({ sessionId }) => {
    let calls = 0,
      markers = 0;
    const services = {
      async cdp(method) {
        ++calls;
        if (method === "Runtime.evaluate") {
          if (calls === 1) throw Error("unavailable");
          return handle("warm");
        }
        assert.equal(method, "Runtime.callFunctionOn");
        throw Error("lost reply");
      },
      clickReady: Promise.resolve(true),
      markPossibleInput() {
        ++markers;
      },
    };
    warmDuringWait(services, sessionId, preparedActionSource, ALL_ACTIONS);
    await delay(16);
    assert.equal(preparedAction(sessionId), undefined);
    warmDuringWait(services, sessionId, preparedActionSource, ALL_ACTIONS);
    await delay(16);
    assert.equal(preparedAction(sessionId), "warm");
    await assert.rejects(
      clickInPage(
        services,
        sessionId,
        new RefMap(),
        "a",
        {},
        0,
        new DeferredFrameSessions(async () => new Map()),
      ),
      /lost reply/,
    );
    assert.equal(calls, 3);
    assert.equal(markers, 1);
    const guarded = preparedClickCall("guard();");
    parse("(" + guarded + ")", { ecmaVersion: "latest" });
    assert(guarded.indexOf("guard()") < guarded.indexOf("return this("));
  }));

test("a program prepared with the pointer click answers a click through its handle", () =>
  withBridge(async ({ sessionId }) => {
    const seen = [];
    const services = {
      now: () => performance.now(),
      async cdp(method, params) {
        seen.push(method);
        if (method === "Runtime.evaluate") {
          assert.equal(params.expression, preparedActionSource(ALL_ACTIONS));
          return handle("full");
        }
        assert.equal(method, "Runtime.callFunctionOn");
        assert.equal(params.objectId, "full");
        assert.equal(params.functionDeclaration, PREPARED_CLICK);
        assert.equal(params.arguments[0].value, "a[href]");
        return { result: { type: "string", value: "confirmed:9,10" } };
      },
      clickReady: Promise.resolve(true),
      markPossibleInput() {},
      async showAgentMousePosition() {},
      async showAgentTaskState() {},
    };
    warmDuringWait(services, sessionId, preparedActionSource, ALL_ACTIONS);
    await delay(16);
    assert.equal(preparedAction(sessionId), "full");
    await clickInPage(services, sessionId, new RefMap(), "a[href]", {}, 0,
      new DeferredFrameSessions(async () => new Map()));
    assert.deepEqual(seen, ["Runtime.evaluate", "Runtime.callFunctionOn"]);
  }));
