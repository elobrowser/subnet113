import { parse } from "acorn";
import test from "node:test";
import assert from "node:assert/strict";
import { clickInPage, fillInPage } from "../../dist/src/driver/page-actions.js";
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

function preview(properties) {
  return {
    result: {
      type: "object",
      objectId: "retained",
      preview: {
        properties: [
          { name: "x", type: "number", value: "30" },
          { name: "y", type: "number", value: "15" },
          ...properties,
        ],
      },
    },
  };
}

for (const mode of ["ready", "waiting", "unverified"]) {
  test("static click final hit validation, guard " + mode, () =>
    withBridge(async () => {
      const gate = Promise.withResolvers();
      const calls = [];
      const services = {
        clickReady: mode === "waiting" ? gate.promise : Promise.resolve(),
        async cdp(method, params) {
          calls.push(params.type ?? method);
          if (method === "Runtime.evaluate") {
            parse(params.expression, { ecmaVersion: "latest" });
            assert.match(params.expression, /finalHitVerified: staticGesture/);
            return preview([
              { name: "staticGesture", type: "boolean", value: "true" },
              { name: "valid", type: "function" },
              {
                name: "finalHitVerified",
                type: "boolean",
                value: String(mode !== "unverified"),
              },
            ]);
          }
          if (method === "Runtime.callFunctionOn") {
            assert.equal(params.objectId, "retained");
            assert.match(params.functionDeclaration, /this.valid/);
            return { result: { value: false } };
          }
          return {};
        },
      };
      const pending = clickInPage(services, "s", new RefMap(), "button");
      if (mode === "ready") {
        await pending;
        assert.deepEqual(calls, [
          "Runtime.evaluate",
          "mousePressed",
          "mouseReleased",
          "Runtime.releaseObject",
        ]);
      } else {
        const failed = assert.rejects(pending, /target changed/);
        if (mode === "waiting") {
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(calls, ["Runtime.evaluate"]);
          gate.resolve();
        }
        await failed;
        assert.deepEqual(calls, [
          "Runtime.evaluate",
          "Runtime.callFunctionOn",
          "Runtime.releaseObject",
        ]);
      }
    }),
  );
}

for (const mode of ["fast", "fallback", "early", "error"]) {
  test("an empty field retains its exact node for verification, " + mode, () =>
    withBridge(async () => {
      const reads = [],
        releases = [];
      let writes = 0,
        queries = 0;
      const services = {
        async cdp(method, params) {
          if (method === "Runtime.evaluate") {
            parse(params.expression, { ecmaVersion: "latest" });
            queries++;
            assert.equal(params.awaitPromise, true);
            assert.equal(params.generatePreview, true);
            return preview(
              mode === "fallback"
                ? []
                : [
                    { name: "field", type: "object" },
                    { name: "kind", type: "string", value: "textarea" },
                  ],
            );
          }
          if (method === "Input.insertText") {
            assert.equal(params.text, "Hello!");
            writes++;
            if (mode === "error") throw Error("Input interrupted");
            return {};
          }
          if (method === "Runtime.releaseObject") {
            releases.push(params.objectId);
            return {};
          }
          assert.equal(method, "Runtime.callFunctionOn");
          if (params.functionDeclaration.includes("return this.field;")) {
            assert.equal(mode, "fallback");
            return {
              result: { type: "object", subtype: "node", objectId: "original" },
            };
          }
          if (params.functionDeclaration.includes("confirmFocusedField")) {
            assert.equal(mode, "fallback");
            assert.equal(params.objectId, "original");
            return {
              result: {
                value: {
                  status: "needsinput",
                  kind: "textarea",
                  before: "",
                  cursorPoint: { x: 1, y: 2 },
                },
              },
            };
          }
          assert.match(params.functionDeclaration, /readFilledValue/);
          assert.equal(
            params.objectId,
            mode === "fallback" ? "original" : "retained",
          );
          if (mode !== "fallback")
            assert.match(params.functionDeclaration, /this.field/);
          reads.push(params.objectId);
          return {
            result: {
              value: {
                actual: mode === "early" && reads.length === 1 ? "" : "Hello!",
                type: "",
              },
            },
          };
        },
      };
      const pending = fillInPage(
        services,
        "s",
        new RefMap(),
        "textarea",
        "Hello!",
      );
      if (mode === "error") await assert.rejects(pending, /Input interrupted/);
      else await pending;
      assert.equal(writes, 1);
      assert.equal(queries, 1);
      assert.equal(reads.length, mode === "early" ? 2 : 1);
      assert.deepEqual(
        releases,
        mode === "fallback" ? ["retained", "original"] : ["retained"],
      );
    }),
  );
}
