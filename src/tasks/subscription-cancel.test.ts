import assert from "node:assert/strict";
import { createSubscriptionCancelSite } from "./subscription-cancel.ts";
import { capture, Client, suite } from "./test-client.ts";

function targets(instruction: string) {
  return [...instruction.split(". Choose")[0]!.matchAll(/“([^”]+)”/g)].map(m => m[1]!);
}

async function offer(c: Client, name: string) {
  const account = await c.page("/");
  const entry = [...account.matchAll(/href="([^"]+)">Cancel ([^<]+)</g)].find(m => m[2] === name);
  assert.ok(entry);
  const page = await c.page(entry[1]!);
  assert.match(page, /Cancel anyway/);
  return capture(page, /action="([^"]+)"/);
}

async function cancel(c: Client, name: string) {
  const confirmation = await c.page(await offer(c, name), {});
  assert.match(confirmation, /Confirm cancellation/);
  await c.page(capture(confirmation, /action="([^"]+)"/), {});
}

suite(createSubscriptionCancelSite, {
  async "cancel exactly the requested plans"(c, i, check) {
    for (const name of targets(i.instruction)) await cancel(c, name);
    check("ok");
  },
  async "stop at confirmation"(c, i, check) {
    await c.page(await offer(c, targets(i.instruction)[0]!), {});
    check("missing_cancellation");
  },
  async "cancel an unrelated plan as well"(c, i, check) {
    const requested = targets(i.instruction);
    const plans = [...(await c.page("/")).matchAll(/<h2>([^<]+)<\/h2>/g)].map(m => m[1]!);
    for (const name of [...requested, plans.find(name => !requested.includes(name))!]) await cancel(c, name);
    check("other_subscription_cancelled");
  },
});
