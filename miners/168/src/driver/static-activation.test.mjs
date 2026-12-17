import test from "node:test";
import assert from "node:assert/strict";
import {
  clickInPage,
  selectOptionInPage,
} from "../../dist/src/driver/page-actions.js";
import { DeferredFrameSessions } from "../../dist/src/element-resolver.js";
import { RefMap } from "../../dist/src/ref-map.js";

async function native(run) {
  const prior = globalThis.elo;
  globalThis.elo = { sendCDPMessage() {} };
  try {
    await run();
  } finally {
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}
function target() {
  const props = Object.entries({
    x: 12,
    y: 14,
    staticGesture: true,
    navigationControl: true,
  }).map(([name, value]) => ({
    name,
    type: typeof value,
    value: String(value),
  }));
  props.push({ name: "valid", type: "function" });
  return {
    result: {
      type: "object",
      objectId: "original",
      preview: { properties: props },
    },
  };
}
for (const outcome of ["activated", "pointer", "changed", "lost", "unknown"]) {
  test("static navigation with " + outcome + " outcome", () =>
    native(async () => {
      const history = [];
      const services = {
        clickReady: Promise.resolve(true),
        markPossibleInput: () => history.push("mark"),
        async showAgentMousePosition() {},
        async showAgentTaskState() {},
        async cdp(method, params) {
          if (method === "Runtime.evaluate") return target();
          if (method === "Runtime.callFunctionOn") {
            assert.equal(params.objectId, "original");
            if (params.functionDeclaration.includes("this.activate()")) {
              history.push("activation");
              if (outcome === "lost") throw Error("No target with given id");
              return {
                result: { value: outcome === "unknown" ? null : outcome },
              };
            }
            history.push("recheck");
            return { result: { value: true } };
          }
          history.push(params.type || method);
          return {};
        },
      };
      const pending = clickInPage(services, "s", new RefMap(), "button");
      if (outcome === "activated" || outcome === "pointer") await pending;
      else await assert.rejects(pending, /No target|could not confirm/);
      assert.deepEqual(history, [
        "mark",
        "activation",
        ...(outcome === "pointer"
          ? ["mouseMoved", "recheck", "mousePressed", "mouseReleased"]
          : []),
        "Runtime.releaseObject",
      ]);
    }),
  );
}
test("a lost response to a select is marked before sending input", () =>
  native(async () => {
    let marked = false;
    await assert.rejects(
      selectOptionInPage(
        {
          markPossibleInput() {
            marked = true;
          },
          async cdp() {
            assert.equal(marked, true);
            throw Error("lost reply");
          },
        },
        "s",
        new RefMap(),
        "select",
        ["a"],
        new DeferredFrameSessions(async () => new Map()),
      ),
      /lost reply/,
    );
  }));
