import test from "node:test";
import assert from "node:assert/strict";
import { PageRefRegistry } from "../../dist/src/page-ref-registry.js";
import { waitForSelectorInPage } from "../../dist/src/driver/page-waits.js";
import { cssWaitExpression } from "../../dist/src/element-resolver.js";

test("document verification dirties the ledger only on a real transition", () => {
  const reg = new PageRefRegistry();
  reg.replace("main", [
    {
      refId: 1,
      backendNodeId: 12,
      documentId: "initial",
      frameProvenance: "page",
    },
  ]);
  const map = reg.forTarget("main");
  assert.equal(
    reg.invalidateChangedDocuments("main", new Map([["", "initial"]])),
    false,
  );
  assert.equal(reg.forTarget("main"), map);
  const next = new Map([["", "next"]]);
  assert.equal(reg.invalidateChangedDocuments("main", next), true);
  assert.equal(reg.isInvalidated("main", "1"), true);
  assert.equal(reg.invalidateChangedDocuments("main", next), false);
  const other = new PageRefRegistry();
  other.restore("main", reg.exportState("main"));
  assert.equal(other.isInvalidated("main", "1"), true);
});

test("CSS wait leaves non-CSS selectors on the ordinary resolver", () => {
  for (const s of [
    "@11",
    'text="Name"',
    "xpath=//a",
    'role:button[name="Go"]',
  ]) {
    assert.equal(cssWaitExpression(s), undefined, s);
  }
  assert.match(cssWaitExpression(".card input"), /__eloQueryAllOpenShadow/);
});
test("visible waits observe after a miss and verify visibility before resolving", async () => {
  let now = 0;
  let calls = 0;
  const services = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    cdp: async (method, params) => {
      assert.equal(method, "Runtime.evaluate");
      assert.equal(params.returnByValue, true);
      assert.match(params.expression, /checkVisibility/);
      calls++;
      if (calls === 1) return { result: { value: "hidden" } };
      assert.equal(params.awaitPromise, true);
      assert.match(params.expression, /MutationObserver/);
      assert.match(params.expression, /disconnect/);
      return { result: { value: "visible" } };
    },
  };
  const ok = await waitForSelectorInPage(
    services,
    "main",
    new Map(),
    "button",
    { timeout: 300 },
    async () => new Map(),
  );
  assert.equal(ok, true);
  assert.equal(calls, 2);
});
