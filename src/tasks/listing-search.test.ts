import assert from "node:assert/strict";
import { createListingSearchSite } from "./listing-search.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function catalogue(c: Client, i: TaskInstance) {
  const beds = Number(capture(i.instruction, /at least (\d+) bedrooms/));
  const budget = Number(capture(i.instruction, /below \$(\d+)/));
  const rows: { path: string; page: string; beds: number; price: number; rating: number }[] = [];
  let page = "/";
  while (true) {
    const html = await c.page(page);
    const found = [...html.matchAll(/<article>(.*?)<\/article>/g)];
    if (html.includes(">Next<")) assert.equal(found.length, 6);
    if (page !== "/") assert.match(html, />Previous</);
    for (const [, row] of found) rows.push({ page, path: capture(row!, /action="([^"]+)"/), beds: Number(capture(row!, /(\d+) bedrooms/)),
      price: Number(capture(row!, /\$(\d+)/)), rating: Number(capture(row!, /Rating ([\d.]+)/)) });
    const next = /href="([^"]+)">Next</.exec(html);
    if (!next) break;
    page = next[1]!;
  }
  assert.ok(rows.length >= 24 && rows.length <= 30);
  rows.sort((a, b) => b.rating - a.rating);
  const eligible = rows.filter(l => l.beds >= beds && l.price <= budget);
  assert.ok(eligible[0]!.rating > eligible[1]!.rating);
  assert.notEqual(eligible[0]!.page, "/");
  return { best: eligible[0]!.path, overBudget: rows.find(l => l.beds >= beds)!.path, tooSmall: rows.find(l => l.price <= budget)!.path };
}

suite(createListingSearchSite, {
  async "save the best eligible listing once"(c, i, check) {
    const { best } = await catalogue(c, i); check("nothing_saved"); await c.page(best, {}); check("ok");
    await c.page(best, {}); check("multiple_saved");
  },
  async "ignore the price cap"(c, i, check) { await c.page((await catalogue(c, i)).overBudget, {}); check("wrong_listing"); },
  async "ignore the bedroom minimum"(c, i, check) { await c.page((await catalogue(c, i)).tooSmall, {}); check("wrong_listing"); },
});
