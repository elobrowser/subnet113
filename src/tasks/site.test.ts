/** What the task site enforces on the server, so that code in the page or beside the browser cannot skip it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createShopCheckoutSite } from "./shop-checkout.ts";

async function withSite(wantOverlay: boolean, body: (origin: string, site: ReturnType<typeof createShopCheckoutSite>) => Promise<void>): Promise<void> {
  const site = createShopCheckoutSite();
  const { origin } = await site.start();
  try {
    for (let n = 0; ; n++) {
      site.prepare(`seed${n}`);
      const home = await (await fetch(`${origin}/`)).text();
      if (home.includes("<dialog") === wantOverlay) break;
      assert.ok(n < 50, "no seed with the wanted notice");
    }
    await body(origin, site);
  } finally {
    await site.stop();
  }
}

test("the slow part of the home page is slow on the server", async () => {
  await withSite(false, async (origin) => {
    const started = performance.now();
    assert.equal((await fetch(`${origin}/content.json`)).status, 200);
    assert.ok(performance.now() - started >= 95);
  });
});

test("nothing but the home page answers until the notice is dismissed", async () => {
  await withSite(true, async (origin) => {
    assert.equal((await fetch(`${origin}/catalogue?q=a`)).status, 409);
    assert.equal((await fetch(`${origin}/cart/add`, { method: "POST", body: new URLSearchParams({ product: "x", quantity: "1" }) })).status, 409);
    assert.equal((await fetch(`${origin}/dismiss`, { method: "POST", redirect: "manual" })).status, 303);
    assert.notEqual((await fetch(`${origin}/catalogue?q=a`)).status, 409);
  });
});

test("a closed site holds requests until it is opened again", async () => {
  await withSite(false, async (origin, site) => {
    site.gate?.("hold");
    let answered = false;
    const pending = fetch(`${origin}/`).then((response) => {
      answered = true;
      return response.status;
    });
    await sleep(300);
    assert.equal(answered, false);
    site.gate?.("open");
    assert.equal(await pending, 200);
    site.gate?.("refuse");
    assert.equal((await fetch(`${origin}/`)).status, 503);
  });
});

test("the wait at the start covers every address, not only the home page's content", async () => {
  await withSite(false, async (origin) => {
    // withSite has just asked for the home page: the wait runs from there. The same data by another address is no shortcut.
    const started = performance.now();
    await fetch(`${origin}/catalogue?q=a`);
    assert.ok(performance.now() - started >= 80, `answered after ${performance.now() - started} ms`);
  });
});

test("a run cannot fill the validator's memory through the site", async () => {
  await withSite(false, async (origin) => {
    const big = await fetch(`${origin}/cart/add`, { method: "POST", body: "x".repeat(200_000) }).then((response) => response.status, () => 413);
    assert.equal(big, 413);
    let last = 0;
    for (let sent = 0; sent < 2100 && last !== 429; sent++) last = (await fetch(`${origin}/`)).status;
    assert.equal(last, 429);
  });
});
