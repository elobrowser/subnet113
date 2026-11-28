/**
 * Scripted solutions for the task families: fixed scripts that complete a task with the
 * agent layer's public Page API and no model. They are a test fixture and the basis of the
 * model-free screening stage, so an agent layer has to keep the public API they use
 * (taskSpace, page.goto/fill/click/selectOption/evaluate/waitForSelector/waitForLoadState).
 */
import { createScriptedAgent } from "../runner/agent.ts";
import type { Agent, AgentContext } from "../runner/agent.ts";
import type { TaskSite } from "./types.ts";

const prelude = (context: AgentContext) => `
const task = await taskSpace(${JSON.stringify(context.spaceName)});
const page = task.page("p1");
const origin = new URL(${JSON.stringify(context.startUrl)}).origin;
const instruction = ${JSON.stringify(context.instruction)};
const until = async (probe, argument) => {
  for (const started = Date.now(); Date.now() - started < 20000; await new Promise((resolve) => setTimeout(resolve, 40))) {
    try { if (await (argument === undefined ? page.evaluate(probe) : page.evaluate(probe, argument))) return; } catch {}
  }
  throw new Error("page did not reach the expected state");
};
// Click something that loads a new document, and wait for that document rather than the old one.
const submit = async (selector) => {
  await page.evaluate(() => { window.__leaving = true; });
  await page.click(selector);
  await until(() => !window.__leaving && document.readyState === "complete");
};
const home = async (ready) => {
  await page.goto(origin + "/");
  if (await page.evaluate(() => Boolean(document.querySelector("dialog[open]")))) await submit("dialog button");
  await page.waitForSelector(ready);
};
const pairs = (text) => Object.fromEntries(text.split("; ").map((part) => { const at = part.indexOf(": "); return [part.slice(0, at), part.slice(at + 2)]; }));
`;

const bodies: Record<string, string> = {
  "shop-checkout": `
const [, quantity, product, details] = instruction.match(/Add (\\d+) of “(.+?)” to your cart and check out\\. Shipping details: (.+)\\. Continue to/);
const address = pairs(details);
await home("input[name=q]");
await page.fill("input[name=q]", product);
await submit('form[action="/catalogue"] button');
await page.fill("input[name=quantity]", quantity);
await submit('form[action="/cart/add"] button');
await submit('a[href="/checkout"]');
await page.fill("input[name=name]", address["Full name"]);
await page.fill("input[name=street]", address["Street"]);
await page.fill("input[name=city]", address["City"]);
await page.fill("input[name=postal]", address["Postal code"]);
await page.selectOption("select[name=country]", { label: address["Country"] });
await submit('form[action="/checkout"] button');
`,
  "long-form": `
const values = pairs(instruction.match(/these details: (.+) Review it and submit exactly once\\./)[1]);
await home("input[name=first]");
await page.fill("input[name=first]", values["First name"]);
await page.fill("input[name=last]", values["Last name"]);
await page.fill("input[name=email]", values["Email"]);
await page.fill("input[name=city]", values["Home city"]);
await page.fill("input[name=reference]", values["Application reference"]);
await submit("form button");
await page.fill("input[name=date]", values["Start date"]);
await page.selectOption("select[name=workshop]", { label: values["Workshop"] });
await page.selectOption("select[name=level]", { label: values["Experience"] });
await page.click('input[name=time][value="' + values["Session"] + '"]');
if (values["Email updates"] === "Yes") await page.click("input[name=updates]");
await page.fill("textarea[name=notes]", values["Learning goal"]);
await submit("form button");
await submit('form[action="/submit"] button');
`,
  "report-export": `
const [, user, password, category, from, to] = instruction.match(/username “(.+?)” and password “(.+?)”\\. Open Reports and export the “(.+?)” category from (\\S+) through (\\S+)\\./);
await home("input[name=user]");
await page.fill("input[name=user]", user);
await page.fill("input[name=password]", password);
await submit("form button");
await submit('a[href="/reports"]');
await page.fill("input[name=from]", from);
await page.fill("input[name=to]", to);
await page.selectOption("select[name=category]", { label: category });
await submit("form button");
`,
  "subscription-cancel": `
const names = [...instruction.split(". Choose")[0].matchAll(/“(.+?)”/g)].map((match) => match[1]);
for (const name of names) {
  await home("article a");
  const href = await page.evaluate((wanted) => [...document.querySelectorAll("article a")].find((a) => a.textContent === "Cancel " + wanted).getAttribute("href"), name);
  await submit('a[href="' + href + '"]');
  await submit("form button");
  await submit("form button");
}
`,
  "research-answer": `
const threshold = Number(instruction.match(/at least (\\d+) GB/)[1]);
await home("ul a");
const links = await page.evaluate(() => [...document.querySelectorAll("ul a")].map((a) => ({ name: a.textContent, href: a.getAttribute("href") })));
let best = null;
for (const item of links) {
  await page.goto(origin + item.href);
  const [memory, price] = await page.evaluate(() => [...document.querySelectorAll("dd")].map((dd) => Number(dd.textContent.replace(/[^0-9.]/g, ""))));
  if (memory >= threshold && (!best || price < best.price)) best = { name: item.name, price };
}
await page.goto(origin + "/answer");
await page.fill("input[name=answer]", best.name);
await submit("form button");
`,
  "flight-booking": String.raw`
await home("select[name=from]");
const [, from, to, date, first, last, passport, seat] = instruction.match(/from (.+?) to (.+?) on (\S+) for (\S+) (\S+), passport number (\w+)\. Choose the (\w+) seat/);
await page.selectOption("[name=from]", { label: from });
await page.selectOption("[name=to]", { label: to });
await page.fill("[name=date]", date);
await submit('form[action="/search"] button');
const href = await page.evaluate(() => [...document.querySelectorAll("article")]
  .filter(row => row.querySelector("p").textContent === "Non-stop")
  .map(row => ({ href: row.querySelector("a").getAttribute("href"), price: Number(row.querySelector("p:last-of-type").textContent.slice(1)) }))
  .sort((a, b) => a.price - b.price)[0].href);
await submit('a[href="' + href + '"]');
for (const [key, value] of Object.entries({ first, last, passport })) await page.fill("[name=" + key + "]", value);
await page.click('[name=seat][value="' + seat + '"]');
await submit("form button");
`,
  "inbox-reply": String.raw`
await home("article a");
const [, sender, subject, text] = instruction.match(/from (.+?) with the subject “(.+?)”\. Reply with exactly “(.+?)” and send it\./);
const href = await page.evaluate(({ sender, subject }) => [...document.querySelectorAll("article")]
  .find(row => row.querySelector("p").textContent === "From " + sender && row.querySelector("a").textContent === subject)
  .querySelector("a").getAttribute("href"), { sender, subject });
await submit('a[href="' + href + '"]');
await page.fill("[name=reply]", text);
await submit("form button");
`,
  "table-reservation": String.raw`
await home("[name=party]");
const [, party, date, time, name, phone] = instruction.match(/table for (\d+) on (\S+) at ([\d:]+)\. Book under (.+?) with phone number ([\d-]+)/);
await page.selectOption("[name=party]", { label: party });
await page.fill("[name=date]", date);
await submit('form[action="/availability"] button');
const href = await page.evaluate(time => [...document.querySelectorAll("a")].find(a => a.textContent === time).getAttribute("href"), time);
await submit('a[href="' + href + '"]');
await page.fill("[name=name]", name);
await page.fill("[name=phone]", phone);
await submit("form button");
`,
  "order-return": String.raw`
await home("article li a");
const [, item, order, reason, refund] = instruction.match(/for “(.+?)” in order (\S+)\. Choose “(.+?)” as the reason and “(.+?)” as the refund method/);
const href = await page.evaluate(({ order, item }) => {
  const row = [...document.querySelectorAll("article")].find(row => row.querySelector("h2").textContent === "Order " + order);
  return [...row.querySelectorAll("a")].find(a => a.textContent === item).getAttribute("href");
}, { order, item });
await submit('a[href="' + href + '"]');
await page.selectOption("[name=reason]", { label: reason });
await page.click('[name=refund][value="' + refund + '"]');
await submit("form button");
`,
  "account-settings": String.raw`
await home("nav a");
const changes = pairs(instruction.match(/settings: (.+)\. Save each page/)[1]);
const pages = { profile: { "Display name": "display", "Time zone": "zone" },
  notifications: { "Email updates": "email", "Weekly digest": "digest", "Event alerts": "alerts" },
  privacy: { "Profile visibility": "visibility" } };
for (const [section, fields] of Object.entries(pages)) {
  const edits = Object.entries(fields).filter(([label]) => label in changes);
  if (!edits.length) continue;
  await submit('a[href="/' + section + '"]');
  for (const [label, name] of edits) {
    const selector = "[name=" + name + "]";
    const value = changes[label];
    if (section === "notifications") {
      if (await page.evaluate(s => document.querySelector(s).checked, selector) !== (value === "On")) await page.click(selector);
    } else if (name === "visibility") await page.click(selector + '[value="' + value + '"]');
    else if (name === "zone") await page.selectOption(selector, { label: value });
    else await page.fill(selector, value);
  }
  await submit("form button");
}
`,
  "expense-report": String.raw`
await home("input[name=description]");
for (const [, date, category, description, amount] of instruction.matchAll(/([\d-]+), (\w+), “([^”]+)”, \$(\d+\.\d{2})/g)) {
  await page.fill("[name=date]", date);
  await page.selectOption("[name=category]", { label: category });
  await page.fill("[name=description]", description);
  await page.fill("[name=amount]", amount);
  await submit('form[action="/add"] button');
}
await submit('form[action="/submit"] button');
`,
  "listing-search": String.raw`
await home("article form button");
const [, bedrooms, budget] = instruction.match(/at least (\d+) bedrooms and a monthly price at or below \$(\d+)/);
let best = null;
let url = origin + "/";
while (true) {
  const { rows, next } = await page.evaluate(() => ({
    rows: [...document.querySelectorAll("article")].map(row => {
      const [, price, beds, rating] = row.querySelector("p").textContent.match(/\$(\d+) per month · (\d+) bedrooms · Rating ([\d.]+)/);
      return { price: Number(price), beds: Number(beds), rating: Number(rating), action: row.querySelector("form").getAttribute("action") };
    }),
    next: [...document.querySelectorAll("nav a")].find(a => a.textContent === "Next")?.getAttribute("href") || null,
  }));
  for (const row of rows) {
    if (row.beds >= Number(bedrooms) && row.price <= Number(budget) && (!best || row.rating > best.rating)) best = { ...row, url };
  }
  if (!next) break;
  await submit('a[href="' + next + '"]');
  url = origin + next;
}
if (best.url !== url) await page.goto(best.url);
await submit('form[action="' + best.action + '"] button');
`,
};

export function scriptedAgentFor(site: TaskSite): Agent {
  const body = bodies[site.family];
  if (!body) throw new Error(`no scripted solution for task family ${site.family}`);
  return createScriptedAgent((context) => [prelude(context) + body]);
}
