import { parse } from "acorn";
import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureSession,
  fieldDocument,
  invalidateSession,
} from "../../dist/src/browser-runtime.js";
import {
  STATIC_FORM_PROGRAM,
  stageFieldProgram,
  tryStaticFill,
} from "../../dist/src/driver/static-fields.js";

import { waitForSelectorInPage } from "../../dist/src/driver/page-waits.js";
import { fillInPage } from "../../dist/src/driver/page-actions.js";
import { DeferredFrameSessions } from "../../dist/src/element-resolver.js";
import { RefMap } from "../../dist/src/ref-map.js";

const field = "#a";
const value = "dummy field content";
async function withBridge(run) {
  const prior = globalThis.elo;
  const targetId = "page-main";
  const sessionId = "session:" + targetId;
  const runtime = {
    sendCDPMessage(payload) {
      const request = JSON.parse(payload);
      const result =
        request.method === "Target.attachToTarget" ? { sessionId } : {};
      queueMicrotask(() => {
        runtime.onCDPMessage(JSON.stringify({ id: request.id, result }));
      });
    },
  };
  globalThis.elo = runtime;
  try {
    assert.equal(await ensureSession(targetId), sessionId);
    const send = (method, params = {}) =>
      runtime.onCDPMessage(JSON.stringify({ sessionId, method, params }));
    const navigate = () =>
      send("Page.frameNavigated", { frame: { id: targetId } });
    const navigateAway = () =>
      send("Page.frameStartedNavigating", { frameId: targetId });
    const navigateChild = () =>
      send("Page.frameNavigated", {
        frame: { id: "child", parentId: targetId },
      });
    const state = {
      prepared: 0,
      edits: 0,
      verified: 0,
      attempted: 0,
      handle: true,
    };
    const service = {
      markPossibleInput() {
        state.attempted++;
      },
      onFillVerified(id) {
        assert.equal(id, sessionId);
        state.verified++;
      },
      async cdp(method, params, id) {
        assert.equal(id, sessionId);
        if (method === "Runtime.evaluate") {
          state.prepared++;
          assert.equal(params.includeCommandLineAPI, true);
          assert.ok(
            params.expression === STATIC_FORM_PROGRAM ||
              params.expression.startsWith(STATIC_FORM_PROGRAM + " ?? ("),
          );
          parse(params.expression, { ecmaVersion: "latest" });
          assert.ok(!params.expression.includes(value));
          state.onPrepare?.();
          return {
            result: state.handle
              ? { type: "function", objectId: "handle" + state.prepared }
              : { type: "object", subtype: "null" },
          };
        }
        assert.equal(method, "Runtime.callFunctionOn");
        state.edits++;
        assert.equal(params.objectId, "handle" + state.prepared);
        assert.deepEqual(params.arguments, [{ value: field }, { value }]);
        assert.ok(!params.functionDeclaration.includes(value));
        parse("(" + params.functionDeclaration + ")", {
          ecmaVersion: "latest",
        });
        if (state.error) throw state.error;
        return { result: { value: state.reply ?? { x: 2, y: 3 } } };
      },
    };
    const fill = (text = value) =>
      tryStaticFill(service, sessionId, field, text);
    await run({
      fill,
      service,
      send,
      state,
      navigate,
      navigateAway,
      navigateChild,
      sessionId,
    });
  } finally {
    invalidateSession();
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}

test("the field program belongs to the observed main document, never a selector or value", () =>
  withBridge(
    async ({
      fill,
      state,
      navigate,
      navigateAway,
      navigateChild,
      sessionId,
    }) => {
      assert.equal(fieldDocument(sessionId), undefined);
      assert.equal(await fill(), undefined);
      navigate();
      const key = fieldDocument(sessionId);
      assert.ok(key);
      for (const text of ["", "a\nb", "a\rb", "a\0b", "x".repeat(513)])
        assert.equal(await fill(text), undefined);
      assert.equal(state.prepared, 0);
      assert.deepEqual(await fill(), { x: 2, y: 3 });
      navigateChild();
      assert.equal(fieldDocument(sessionId), key);
      assert.deepEqual(await fill(), { x: 2, y: 3 });
      assert.equal(state.prepared, 1);
      assert.equal(state.edits, 2);
      assert.equal(state.verified, 2);
      assert.equal(state.attempted, 2);
      navigateAway();
      assert.equal(fieldDocument(sessionId), undefined);
      assert.equal(await fill(), undefined);
      navigate();
      assert.notEqual(fieldDocument(sessionId), key);
      assert.deepEqual(await fill(), { x: 2, y: 3 });
      assert.equal(state.prepared, 2);
      assert.equal(state.edits, 3);
      assert.equal(state.verified, 3);
      assert.equal(state.attempted, 3);
    },
  ));

test("the resolver gets the original retry budget on a pre-focus miss", () =>
  withBridge(async ({ fill, state, navigate }) => {
    navigate();
    state.reply = { miss: true };
    assert.equal(await fill(), undefined);
    assert.equal(state.edits, 1);
    assert.equal(state.attempted, 0);
    assert.equal(state.verified, 0);
  }));

test("a lost response or failed edit cannot be replayed", () =>
  withBridge(async ({ fill, state, navigate }) => {
    navigate();
    state.error = Error("response lost");
    await assert.rejects(fill(), /response lost/);
    assert.equal(state.edits, 1);
    assert.equal(state.attempted, 1);
    state.error = undefined;
    state.reply = { failed: true };
    await assert.rejects(fill(), /could not verify/);
    assert.equal(state.edits, 2);
    assert.equal(state.attempted, 2);
    assert.equal(state.verified, 0);
  }));

test("a changed document or unsupported renderer never receives the edit", () =>
  withBridge(async ({ fill, state, navigate, navigateAway }) => {
    navigate();
    state.onPrepare = navigateAway;
    assert.equal(await fill(), undefined);
    navigate();
    state.onPrepare = undefined;
    state.handle = false;
    assert.equal(await fill(), undefined);
    assert.equal(await fill(), undefined);
    assert.equal(state.prepared, 2);
    assert.equal(state.edits, 0);
    assert.equal(state.attempted, 0);
    assert.equal(state.verified, 0);
  }));

test("the public driver falls back only on a confirmed pre-focus miss", () =>
  withBridge(async ({ service, state, sessionId, navigate }) => {
    navigate();
    const seen = [];
    const driver = {
      ...service,
      async cdp(method, params, id) {
        seen.push(method);
        if (
          method === "Runtime.evaluate" &&
          !params.expression.startsWith(STATIC_FORM_PROGRAM)
        )
          throw Error("entered standard resolver");
        return service.cdp(method, params, id);
      },
      async showAgentMousePosition() {},
    };
    const run = () =>
      fillInPage(
        driver,
        sessionId,
        new RefMap(),
        field,
        value,
        {},
        new DeferredFrameSessions(async () => assert.fail("no frame needed")),
      );
    state.reply = { miss: true };
    await assert.rejects(run(), /entered standard resolver/);
    assert.deepEqual(seen, [
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.evaluate",
    ]);
    assert.equal(state.attempted, 0);
    seen.length = 0;
    state.error = Error("response lost");
    await assert.rejects(run(), /response lost/);
    assert.deepEqual(seen, ["Runtime.callFunctionOn"]);
    assert.equal(state.attempted, 1);
    seen.length = 0;
    state.error = undefined;
    state.reply = { x: 1, y: 2 };
    await run();
    assert.deepEqual(seen, ["Runtime.callFunctionOn"]);
    assert.equal(state.verified, 1);
    assert.equal(state.attempted, 2);
  }));

test("invalidating contexts or dropping a session prevents handle reuse", () =>
  withBridge(async ({ fill, service, state, sessionId, send, navigate }) => {
    navigate();
    for (const key of ["markPossibleInput", "onFillVerified"]) {
      assert.equal(
        await tryStaticFill(
          { ...service, [key]: undefined },
          sessionId,
          field,
          value,
        ),
        undefined,
      );
    }
    assert.equal(state.prepared, 0);
    await fill();
    send("Runtime.executionContextsCleared");
    assert.equal(fieldDocument(sessionId), undefined);
    assert.equal(await fill(), undefined);
    navigate();
    await fill();
    invalidateSession("page-main");
    assert.equal(fieldDocument(sessionId), undefined);
    assert.equal(await fill(), undefined);
    assert.equal(state.prepared, 2);
    assert.equal(state.edits, 2);
    assert.equal(state.verified, 2);
  }));

for (const mode of ["success", "lost", "unconfirmed", "navigated"]) {
  test("the first native probe keeps the original node on " + mode, () =>
    withBridge(
      async ({ service, state, sessionId, navigate, navigateAway }) => {
        navigate();
        const seen = [];
        const driver = {
          ...service,
          async showAgentMousePosition() {},
          async cdp(method, params, id) {
            assert.equal(id, sessionId);
            seen.push(method);
            if (method === "Runtime.evaluate") {
              assert.equal(seen.length, 1);
              assert.equal(params.awaitPromise, true);
              assert.equal(params.generatePreview, true);
              assert.ok(!params.expression.includes(value));
              assert.ok(
                params.expression.startsWith(STATIC_FORM_PROGRAM + " ?? ("),
              );
              parse(params.expression, { ecmaVersion: "latest" });
              if (mode === "lost") throw Error("response lost");
              if (mode === "unconfirmed") return {};
              if (mode === "navigated") navigateAway();
              return {
                result: {
                  type: "object",
                  subtype: "node",
                  className: "HTMLInputElement",
                  objectId: "native",
                },
              };
            }
            if (method === "Input.insertText") {
              assert.equal(params.text, value);
              return {};
            }
            assert.equal(params.objectId, "native");
            if (method === "Runtime.releaseObject") return {};
            assert.equal(method, "Runtime.callFunctionOn");
            if (params.functionDeclaration.includes("confirmFocusedField"))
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
            assert.match(params.functionDeclaration, /readFilledValue/);
            return { result: { value: { actual: value, type: "text" } } };
          },
        };
        const pending = fillInPage(
          driver,
          sessionId,
          new RefMap(),
          field,
          value,
          {},
          new DeferredFrameSessions(async () => assert.fail("no frame needed")),
        );
        if (mode === "success") {
          await pending;
          assert.deepEqual(seen, [
            "Runtime.evaluate",
            "Runtime.callFunctionOn",
            "Input.insertText",
            "Runtime.callFunctionOn",
            "Runtime.releaseObject",
          ]);
          assert.equal(state.verified, 1);
        } else {
          await assert.rejects(
            pending,
            /response lost|could not verify|lost its document/,
          );
          assert.deepEqual(seen, ["Runtime.evaluate"]);
          assert.equal(state.attempted, 1);
          assert.equal(state.verified, 0);
        }
      },
    ),
  );
}

test("a confirmed CSS wait stages one document-local program without editing", () =>
  withBridge(async ({ navigate, navigateAway, sessionId, service, state }) => {
    navigate();
    const seen = [];
    const driver = {
      ...service,
      now: () => 0,
      async cdp(method, params, id) {
        seen.push(method);
        assert.equal(id, sessionId);
        if (method === "Runtime.evaluate") {
          parse(params.expression, { ecmaVersion: "latest" });
          if (seen.length === 1) {
            assert.equal(params.includeCommandLineAPI, true);
            assert.equal(params.returnByValue, false);
            assert.match(params.expression, /result==="visible"/);
            assert.match(params.expression, /function prepareField/);
            assert.ok(!params.expression.includes(STATIC_FORM_PROGRAM));
            assert.ok(!params.expression.includes(value));
            return { result: { type: "function", objectId: "wait" } };
          }
          assert.equal(params.returnByValue, true);
          assert.ok(!params.expression.includes("function prepareField"));
          return { result: { type: "string", value: "visible" } };
        }
        assert.equal(method, "Runtime.callFunctionOn");
        assert.equal(params.objectId, "wait");
        assert.equal(
          params.functionDeclaration.includes(STATIC_FORM_PROGRAM),
          seen.length === 3,
        );
        assert.ok(!params.functionDeclaration.includes(value));
        parse("(" + params.functionDeclaration + ")", {
          ecmaVersion: "latest",
        });
        assert.deepEqual(params.arguments, [{ value: field }, { value }]);
        return { result: { value: { x: 1, y: 2 } } };
      },
    };
    const wait = () =>
      waitForSelectorInPage(
        driver,
        sessionId,
        new RefMap(),
        field,
        {},
        async () => assert.fail("no frame needed"),
      );
    assert.equal(await wait(), true);
    assert.equal(await wait(), true);
    assert.equal(state.attempted, 0);
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await tryStaticFill(driver, sessionId, field, value), {
        x: 1,
        y: 2,
      });
    assert.equal(state.attempted, 2);
    assert.equal(state.verified, 2);
    assert.deepEqual(seen, [
      "Runtime.evaluate",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
    ]);
    navigateAway();
    assert.equal(
      await tryStaticFill(driver, sessionId, field, value),
      undefined,
    );
    assert.equal(seen.length, 4);
  }));

test("a stale wait, exceptions or missing IDs cannot arm an editor", () =>
  withBridge(async ({ sessionId, navigate }) => {
    assert.equal(stageFieldProgram(sessionId), undefined);
    navigate();
    const accept = stageFieldProgram(sessionId);
    const result = { type: "function", objectId: "wait" };
    assert.equal(accept({ result: { type: "function" } }), false);
    assert.equal(
      accept({ result: { type: "string", value: "elapsed" } }),
      false,
    );
    assert.equal(
      accept({ result, exceptionDetails: { text: "page changed" } }),
      false,
    );
    navigate();
    assert.equal(accept({ result }), false);
    assert.equal(stageFieldProgram(sessionId)({ result }), true);
    assert.equal(stageFieldProgram(sessionId), undefined);
  }));

for (const mode of ["unsupported", "lost", "miss"])
  test("staged editor keeps one-shot semantics on " + mode, () =>
    withBridge(async ({ sessionId, navigate, service, state }) => {
      navigate();
      assert.equal(
        stageFieldProgram(sessionId)({
          result: { type: "function", objectId: "staged" },
        }),
        true,
      );
      const seen = [];
      const driver = {
        ...service,
        async cdp(method, params, id) {
          assert.equal(id, sessionId);
          assert.equal(params.objectId, "staged");
          seen.push(method);
          if (method === "Runtime.releaseObject") return {};
          if (mode === "lost") throw Error("response lost");
          return {
            result: {
              value: { miss: true, unsupported: mode === "unsupported" },
            },
          };
        },
      };
      const edit = () => tryStaticFill(driver, sessionId, field, value);
      if (mode === "lost") await assert.rejects(edit(), /response lost/);
      else assert.equal(await edit(), undefined);
      assert.equal(state.attempted, +(mode === "lost"));
      assert.equal(state.verified, 0);
      if (mode === "unsupported") {
        assert.equal(await edit(), undefined);
        assert.deepEqual(seen, [
          "Runtime.callFunctionOn",
          "Runtime.releaseObject",
        ]);
      } else assert.deepEqual(seen, ["Runtime.callFunctionOn"]);
    }),
  );
