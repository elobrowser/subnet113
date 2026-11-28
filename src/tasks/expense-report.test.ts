import assert from "node:assert/strict";
import { createExpenseReportSite } from "./expense-report.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function draft(c: Client, i: TaskInstance, mistake = "") {
  const items = [...i.instruction.matchAll(/([\d-]+), (\w+), “([^”]+)”, \$([\d.]+\d)/g)]
    .map(([, date, category, description, amount]) => ({ date: date!, category: category!, description: description!, amount: amount! + "0" }));
  assert.ok(items.length === 3 || items.length === 4);
  assert.match(await c.page("/"), /Add item/);
  if (mistake === "missing") items.pop();
  if (mistake === "extra") items.push(items[0]!);
  if (mistake === "mismatch") items[0]!.amount = "0.01";
  let html = "";
  for (const item of items.reverse()) html = await c.page("/add", item);
  return html;
}

suite(createExpenseReportSite, {
  async "edit the draft and submit numerically equivalent amounts"(c, i, check) {
    await draft(c, i);
    const html = await c.page("/add", { date: "2027-10-01", category: "Meals", description: "Duplicate lunch", amount: "12" });
    const remove = capture(html, /<h2>Duplicate lunch<\/h2>.*?action="(\/remove\/\d+)"/);
    assert.doesNotMatch(await c.page(remove, {}), /Duplicate lunch/);
    check("no_submission"); await c.page("/submit", {}); check("ok");
    await c.page("/submit", {}); check("multiple_submissions");
  },
  async "too few items"(c, i, check) { await draft(c, i, "missing"); await c.page("/submit", {}); check("missing_item"); },
  async "duplicate extra item"(c, i, check) { await draft(c, i, "extra"); await c.page("/submit", {}); check("extra_item"); },
  async "wrong amount"(c, i, check) { await draft(c, i, "mismatch"); await c.page("/submit", {}); check("item_mismatch"); },
});
