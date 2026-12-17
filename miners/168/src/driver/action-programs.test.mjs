import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "acorn";
import {
  controlPrograms,
  mainControlQuery,
} from "../../dist/src/element-resolver.js";
import { prepareActionSource } from "../../dist/src/driver/action-target.js";
import { warmActionPrograms } from "../../dist/src/driver/page-actions.js";

test("warmup shares only immutable code, never a selector or node", () => {
  warmActionPrograms();
  const first = controlPrograms();
  warmActionPrograms();
  assert.equal(first, controlPrograms());
  assert.ok(Object.isFrozen(first));
  for (const source of [first.click, first.focus]) {
    for (const selector of [
      'input[data-note="unique Ω"]',
      'button[name="private"]',
    ]) {
      const expr = "(" + source + ")(" + mainControlQuery(selector) + ")";
      const call = parse(expr, { ecmaVersion: "latest" }).body[0].expression;
      assert.equal(call.type, "CallExpression");
      assert.equal(call.arguments.length, 1);
      assert.equal(call.callee.type, "ArrowFunctionExpression");
    }
    assert.doesNotMatch(source, /unique Ω|private/);
  }
});

test("preparing static programs keeps line breaks and multiline literals intact", () => {
  const ordinary = "  // note\n  return\n   '  //keep';";
  assert.equal(prepareActionSource(ordinary), "\nreturn\n'  //keep';");
  for (const literal of ["`a\n  //keep`", "'a\\\n  //keep'"]) {
    const source = "  const literal = " + literal + ";";
    assert.equal(prepareActionSource(source), source);
  }
});

test("query preparation preserves arbitrary selector text", () => {
  warmActionPrograms();
  for (const selector of [
    'input[data-note="unique Ω"]',
    "a[href='https://example.test/abc']",
    "label[title='雪\u2028  //傘']",
    'div[data-text="a\\b\n  //keep"]',
  ]) {
    const expr = mainControlQuery(selector);
    const call = parse(expr, { ecmaVersion: "latest" }).body[0].expression;
    const ret = call.callee.body.body.at(-1);
    assert.equal(ret.argument.arguments[0].value, selector);
  }
});
