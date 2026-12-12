import assert from "node:assert/strict";
import { createOrderReturnSite } from "./order-return.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function requestReturn(c: Client, i: TaskInstance, mistake = "") {
  const [, item, number, reason, refund] = i.instruction.match(/for “(.+?)” in order (R-\d+)\. Choose “(.+?)” as the reason and “(.+?)”/)!;
  const orders = [...(await c.page("/")).matchAll(/<article>(.*?)<\/article>/g)].map(m => ({
    number: capture(m[1]!, /Order (R-\d+)</), items: [...m[1]!.matchAll(/href="([^"]+)">([^<]+)</g)],
  }));
  assert.ok(orders.length >= 4 && orders.length <= 6);
  assert.ok(orders.every(o => o.items.length >= 1 && o.items.length <= 3));
  assert.equal(orders.filter(o => o.items.some(m => m[2] === item)).length, 2);
  const order = orders.find(o => (o.number === number) !== (mistake === "order") && o.items.some(m => m[2] === item))!;
  const path = order.items.find(m => (m[2] === item) !== (mistake === "item"))![1]!;
  const html = await c.page(path);
  await c.page(path, {
    reason: mistake === "reason" ? [...html.matchAll(/<option>([^<]+)/g)].find(m => m[1] !== reason)![1]! : reason!,
    refund: mistake === "refund" ? [...html.matchAll(/name="refund" value="([^"]+)"/g)].find(m => m[1] !== refund)![1]! : refund!,
  });
}

suite(createOrderReturnSite, {
  async "return once"(c, i, check) { check("no_return"); await requestReturn(c, i); check("ok"); await requestReturn(c, i); check("multiple_returns"); },
  async "same item in another order"(c, i, check) { await requestReturn(c, i, "order"); check("wrong_order"); },
  async "another item in the right order"(c, i, check) { await requestReturn(c, i, "item"); check("wrong_item"); },
  async "wrong reason"(c, i, check) { await requestReturn(c, i, "reason"); check("wrong_reason"); },
  async "wrong refund method"(c, i, check) { await requestReturn(c, i, "refund"); check("wrong_refund_method"); },
});
