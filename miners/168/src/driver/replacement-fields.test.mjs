import { parse } from "acorn";
import test from "node:test";
import assert from "node:assert/strict";
import {
  STATIC_FORM_PROGRAM,
  documentFieldScroll,
  nativeFieldGetter,
  fullFieldSelection,
} from "../../dist/src/driver/static-fields.js";
import { singleOptionIndex } from "../../dist/src/driver/page-actions.js";

test("prefilled text requires the original value and the entire UTF-16 range", () => {
  const text = "汉字🙂 abc";
  const field = { value: text, selectionStart: 0, selectionEnd: text.length };
  assert.equal(fullFieldSelection(field, text), true);
  for (const changed of [
    { value: "replacement" },
    { selectionStart: 1 },
    { selectionEnd: text.length - 1 },
    { selectionStart: null },
    { selectionEnd: null },
  ]) {
    assert.equal(fullFieldSelection({ ...field, ...changed }, text), false);
  }
});

test("native field checks reject both own attributes and patched getters", () => {
  const field = new Map();
  assert.equal(nativeFieldGetter(field, Map.prototype, "size"), true);
  assert.equal(nativeFieldGetter(field, Map.prototype, "missing"), false);
  assert.equal(
    nativeFieldGetter(
      field,
      {
        get size() {
          throw Error("should not run");
        },
      },
      "size",
    ),
    false,
  );
  Object.defineProperty(field, "size", {
    get() {
      throw Error("should not run");
    },
  });
  assert.equal(nativeFieldGetter(field, Map.prototype, "size"), false);
});

test("preparation permits a fresh locator only before focus and checks both edit and result", () => {
  parse(STATIC_FORM_PROGRAM, { ecmaVersion: "latest" });
  const before = STATIC_FORM_PROGRAM.indexOf("el.focus(");
  const write = STATIC_FORM_PROGRAM.indexOf('doc.execCommand("insertText"');
  assert.ok(before > 0 && write > before);
  for (const check of [
    'nativeGetter(el,proto,"value")',
    'nativeGetter(el,proto,"selectionStart")',
    'nativeGetter(el,proto,"selectionEnd")',
    "Object.keys(inspect(node))",
    "!el.isConnected",
  ]) {
    assert.ok(STATIC_FORM_PROGRAM.slice(0, before).includes(check), check);
  }
  assert.ok(
    STATIC_FORM_PROGRAM.slice(before, write).includes("fullySelected(el,old)"),
  );
  assert.ok(!STATIC_FORM_PROGRAM.slice(before).includes("return miss"));
  assert.ok(STATIC_FORM_PROGRAM.slice(write).includes("trusted!==1"));
  assert.ok(STATIC_FORM_PROGRAM.slice(write).includes("el.value!==value"));
  assert.equal(
    STATIC_FORM_PROGRAM.split('doc.execCommand("insertText"').length,
    2,
  );
});

test("single declarative option looks up only its exact index and verifies every supplied condition", () => {
  const choices = {
    length: 4000,
    get 3999() {
      return { label: "Final", value: "same" };
    },
    get 0() {
      throw Error("a direct index must skip unrelated options");
    },
  };
  assert.equal(
    singleOptionIndex(choices, { index: 3999, label: "Final", value: "same" }),
    3999,
  );
  assert.equal(singleOptionIndex(choices, { index: 3999, label: "First" }), -1);
  assert.equal(singleOptionIndex(choices, { index: 3999, value: "other" }), -1);
  for (const index of [4000, -1, 1.5, NaN])
    assert.equal(singleOptionIndex(choices, { index }), -1);
});

test("string, label and value lookup preserve option order including repeated values", () => {
  const choices = [
    { value: "same", label: "A" },
    { value: "same", label: "B" },
    { value: "B", label: "C" },
  ];
  assert.equal(singleOptionIndex(choices, "B"), 1);
  assert.equal(singleOptionIndex(choices, { value: "B" }), 2);
  assert.equal(singleOptionIndex(choices, { value: "same" }), 0);
  assert.equal(singleOptionIndex(choices, { value: "same", label: "B" }), 1);
  assert.equal(singleOptionIndex(choices, { value: "B", label: "B" }), -1);
  assert.equal(singleOptionIndex(choices, { index: 1 }), 1);
});

test("only an ordinary document scroller can reveal a field inline", () => {
  const root = { scrollHeight: 1800, scrollLeft: 0, parentElement: null };
  const form = { parentElement: root };
  const field = { parentElement: form };
  const doc = { scripts: [], scrollingElement: root };
  const plain = {
    position: "static",
    overflowX: "visible",
    overflowY: "visible",
    transform: "none",
    scrollSnapType: "none",
  };
  const allowed = (changes = {}, height = 600) =>
    documentFieldScroll(field, doc, height, (node) =>
      node === form ? { ...plain, ...changes } : plain,
    );
  assert.equal(allowed(), true);
  assert.equal(allowed({}, 2000), false);
  for (const style of [
    { position: "fixed" },
    { position: "sticky" },
    { overflowY: "auto" },
    { overflowX: "hidden" },
    { transform: "translateY(4px)" },
    { scrollSnapType: "y mandatory" },
  ])
    assert.equal(allowed(style), false);
  root.scrollLeft = 2;
  assert.equal(allowed(), false);
  root.scrollLeft = 0;
  doc.scripts.push({});
  assert.equal(allowed(), false);
});

test("an offscreen field is checked again after the scroll and before focus", () => {
  const check = STATIC_FORM_PROGRAM.indexOf("Object.keys(inspect(node))");
  const scroll = STATIC_FORM_PROGRAM.indexOf("el.scrollIntoView(");
  const focus = STATIC_FORM_PROGRAM.indexOf("el.focus(");
  assert.ok(check > 0 && check < scroll && scroll < focus);
  const after = STATIC_FORM_PROGRAM.slice(scroll, focus);
  assert.ok(after.includes("!point()"));
  assert.ok(after.includes("!el.isConnected"));
  assert.ok(after.includes("el.value!==old"));
  assert.ok(after.includes("doc.activeElement!==previous"));
});
