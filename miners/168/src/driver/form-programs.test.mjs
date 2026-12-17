import { parse } from "acorn";
import test from "node:test";
import assert from "node:assert/strict";
import {
  fillInPage,
  selectOptionInPage,
} from "../../dist/src/driver/page-actions.js";
import {
  DeferredFrameSessions,
  fieldUsesSlot,
} from "../../dist/src/element-resolver.js";
import { RefMap } from "../../dist/src/ref-map.js";

async function withBridge(run) {
  const prior = globalThis.elo;
  try {
    globalThis.elo = { sendCDPMessage() {} };
    await run();
  } finally {
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}
function fieldReply() {
  return {
    result: {
      type: "object",
      subtype: "node",
      className: "HTMLInputElement",
      objectId: "original",
    },
  };
}
function listed() {
  return new DeferredFrameSessions(async () =>
    assert.fail("unexpected frame lookup"),
  );
}
test("field shortcuts reject both slotted controls and slotted ancestors", () => {
  const parent = { parentElement: null, assignedSlot: null };
  const field = { parentElement: parent, assignedSlot: null };
  assert.equal(fieldUsesSlot(field), false);
  parent.assignedSlot = {};
  assert.equal(fieldUsesSlot(field), true);
  parent.assignedSlot = null;
  field.assignedSlot = {};
  assert.equal(fieldUsesSlot(field), true);
});

for (const state of ["done", "detached", "invalid"]) {
  test(
    "native picker keeps the node and sends a separate value, " + state,
    () =>
      withBridge(async () => {
        const actions = [];
        const value = "2026-01-12";
        const services = {
          async cdp(method, params) {
            actions.push(method);
            if (method === "Runtime.evaluate") {
              parse(params.expression, { ecmaVersion: "latest" });
              assert.match(params.expression, /specialized/);
              const script = params.expression;
              assert.ok(script.indexOf("fieldUsesSlot(el)") > -1);
              assert.ok(
                script.indexOf("fieldUsesSlot(el)") <
                  script.indexOf("if (specialized) return el"),
              );
              assert.ok(
                script.lastIndexOf("fieldUsesSlot(el)") >
                  script.indexOf("el.focus("),
              );
              assert.ok(!params.expression.includes(value));
              return fieldReply();
            }
            assert.equal(params.objectId, "original");
            if (method === "Runtime.releaseObject") return {};
            assert.equal(method, "Runtime.callFunctionOn");
            parse("(" + params.functionDeclaration + ")", {
              ecmaVersion: "latest",
            });
            assert.match(params.functionDeclaration, /document.activeElement/);
            assert.match(params.functionDeclaration, /this\.type === type/);
            const script = params.functionDeclaration;
            assert.ok(script.indexOf("fieldUsesSlot(this)") > -1);
            assert.ok(
              script.indexOf("fieldUsesSlot(this)") <
                script.indexOf("this.focus("),
            );
            assert.ok(
              script.lastIndexOf("fieldUsesSlot(this)") >
                script.indexOf("this.focus("),
            );
            assert.ok(
              script.lastIndexOf("fieldUsesSlot(this)") <
                script.indexOf("this.value = next"),
            );
            assert.ok(!params.functionDeclaration.includes(value));
            assert.deepEqual(params.arguments, [{ value }]);
            if (state === "detached") return { result: { value: null } };
            if (state === "invalid")
              return { result: { value: { error: "malformed value" } } };
            return { result: { value: { status: "done", kind: "input" } } };
          },
        };
        const pending = fillInPage(
          services,
          "s",
          new RefMap(),
          "input",
          value,
          {},
          listed(),
        );
        if (state === "done") await pending;
        if (state === "detached")
          await assert.rejects(pending, /focus or field state changed/);
        if (state === "invalid")
          await assert.rejects(pending, /malformed value/);
        assert.deepEqual(actions, [
          "Runtime.evaluate",
          "Runtime.callFunctionOn",
          "Runtime.releaseObject",
        ]);
      }),
  );
}

test("plain select still identifies options by index and does not replay a lost response", () =>
  withBridge(async () => {
    for (const fail of [false, true]) {
      let requests = 0;
      const services = {
        async cdp(method, p) {
          assert.equal(method, "Runtime.evaluate");
          parse(p.expression, { ecmaVersion: "latest" });
          assert.match(p.expression, /selectNative/);
          assert.match(p.expression, /assignedSlot/);
          assert.doesNotMatch(p.expression, /composedDescendantMatches/);
          requests++;
          if (fail) throw new Error("response lost");
          return { result: { value: { selected: ["same"] } } };
        },
      };
      const reply = selectOptionInPage(
        services,
        "s",
        new RefMap(),
        "select",
        [{ index: 1 }],
        listed(),
      );
      if (fail) await assert.rejects(reply, /response lost/);
      else assert.deepEqual(await reply, ["same"]);
      assert.equal(requests, 1);
    }
  }));
for (const result of ["exact", "stale", "error"]) {
  test(
    "a selected prefilled field gets only one trusted insertion, " + result,
    () =>
      withBridge(async () => {
        let writes = 0,
          reads = 0;
        const pending = Promise.withResolvers();
        const services = {
          async cdp(method, p) {
            if (method === "Runtime.evaluate") return fieldReply();
            if (method === "Runtime.releaseObject") return {};
            if (method === "Input.insertText") {
              writes++;
              return pending.promise;
            }
            if (p.functionDeclaration.includes("confirmFocusedField")) {
              assert.match(p.functionDeclaration, /selectionEnd/);
              return {
                result: {
                  value: { status: "needsinput", kind: "input", before: "old" },
                },
              };
            }
            assert.match(p.functionDeclaration, /readFilledValue/);
            reads++;
            return {
              result: {
                value: {
                  actual: reads === 1 && result === "stale" ? "old" : "new",
                  type: "text",
                },
              },
            };
          },
        };
        const f = fillInPage(
          services,
          "s",
          new RefMap(),
          "input",
          "new",
          {},
          listed(),
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(writes, 1);
        assert.equal(reads, 1);
        if (result === "error") {
          pending.reject(Error("input failed"));
          await assert.rejects(f, /input failed/);
        } else {
          pending.resolve();
          await f;
        }
        assert.equal(reads, result === "stale" ? 2 : 1);
        assert.equal(writes, 1);
      }),
  );
}
for (const value of ["12.75", "bad", ""]) {
  test(
    "numeric preview keeps validation, trusted insertion and deletion for " +
      JSON.stringify(value),
    () =>
      withBridge(async () => {
        const inputs = [];
        const services = {
          async cdp(method, p) {
            if (method === "Runtime.evaluate") {
              parse(p.expression, { ecmaVersion: "latest" });
              assert.match(p.expression, /kind:"number"/);
              return {
                result: {
                  type: "object",
                  objectId: "original",
                  preview: {
                    properties: [
                      { name: "field", type: "object" },
                      { name: "kind", type: "string", value: "number" },
                      { name: "x", type: "number", value: "10" },
                      { name: "y", type: "number", value: "20" },
                      { name: "before", type: "string", value: "3" },
                    ],
                  },
                },
              };
            }
            if (method === "Runtime.releaseObject") return {};
            if (method.startsWith("Input.")) {
              inputs.push(
                method === "Input.insertText" ? p.text : p.type + ":" + p.key,
              );
              return {};
            }
            assert.equal(method, "Runtime.callFunctionOn");
            assert.match(p.functionDeclaration, /readFilledValue/);
            assert.match(p.functionDeclaration, /this\.field/);
            return { result: { value: { actual: value, type: "number" } } };
          },
        };
        const f = fillInPage(
          services,
          "s",
          new RefMap(),
          "input",
          value,
          {},
          listed(),
        );
        if (value === "bad") await assert.rejects(f, /non-numeric/);
        else await f;
        assert.deepEqual(
          inputs,
          value === "bad"
            ? []
            : value === ""
              ? ["rawKeyDown:Delete", "keyUp:Delete"]
              : [value],
        );
      }),
  );
}

test("fallback picker rejects a focus-time type change before setting text", () =>
  withBridge(async () => {
    let calls = 0;
    const services = {
      async cdp(method, params) {
        if (method === "Runtime.evaluate") return fieldReply();
        if (method === "Runtime.releaseObject") return {};
        assert.equal(method, "Runtime.callFunctionOn");
        const script = params.functionDeclaration;
        if (++calls === 1) return { result: { value: { status: "prepare" } } };
        parse("(" + script + ")", { ecmaVersion: "latest" });
        const focus = script.indexOf("this.focus(");
        const guard = script.indexOf("this.type !== type", focus);
        const mutation = script.indexOf("this.value = nextValue", focus);
        assert.ok(focus > -1 && focus < guard && guard < mutation);
        return { result: { value: { error: "field changed during focus" } } };
      },
    };
    await assert.rejects(
      fillInPage(
        services,
        "s",
        new RefMap(),
        "input",
        "2026-01-12",
        {},
        listed(),
      ),
      /field changed during focus/,
    );
    assert.equal(calls, 2);
  }));
