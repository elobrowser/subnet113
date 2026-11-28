import assert from "node:assert/strict";
import { sandboxAvailable } from "../sandbox/box.ts";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { TaskInstance, TaskSite } from "../tasks/types.ts";
import { createModelAgent, createScriptedAgent, extractScript } from "./agent.ts";
import { runOnce, runSuites } from "./run.ts";

const sdkPath = fileURLToPath(new URL("../../.work/baseline/package/elo-browser/dist/out/index.js", import.meta.url));
const environment = { browser: "standin" as const };
const skip = !sandboxAvailable() ? "the stand-in browser and its sandbox run on Linux only" : existsSync(sdkPath) ? false : "baseline not built (scripts/build-baseline.sh)";

/** One page with a name field and a Save button; the server remembers what was saved. */
function createEchoSite(): TaskSite & { saved: string[] } {
  const saved: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://x");
    if (url.pathname === "/save") {
      saved.push(url.searchParams.get("name") ?? "");
      response.end("<h1>Saved</h1>");
      return;
    }
    response.setHeader("content-type", "text/html");
    response.end('<form action="/save"><label>Name <input name="name"></label><button>Save</button></form>');
  });
  let origin = "";
  return {
    family: "echo",
    saved,
    async start() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return { origin };
    },
    prepare(seed): TaskInstance {
      saved.length = 0;
      return { id: `echo:${seed}`, family: "echo", seed, instruction: `Save the name ${seed}.`, startUrl: `${origin}/`, timeoutMs: 30_000 };
    },
    check(instance) {
      return saved.length === 1 && saved[0] === instance.seed ? { pass: true, reason: "ok" } : { pass: false, reason: "not_saved" };
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const solve = (spaceName: string, startUrl: string, name: string) => `
const task = await taskSpace(${JSON.stringify(spaceName)});
const page = task.page("p1");
await page.goto(${JSON.stringify(startUrl)});
await page.fill("loc=css:input[name=name]", ${JSON.stringify(name)});
await page.click("loc=css:button");
await page.waitForURL(/\\/save/);
`;

test("extractScript reads one fenced block and nothing else", () => {
  assert.equal(extractScript("```js\nconsole.log(1)\n```"), "console.log(1)\n");
  assert.equal(extractScript("DONE"), null);
});

test("a scripted run on the stand-in passes only when the server saw the right value", { skip }, async () => {
  const site = createEchoSite();
  await site.start();
  try {
    const instance = site.prepare("Ada");
    const good = await runOnce(environment, { sdkPath }, instance, createScriptedAgent((c) => [solve(c.spaceName, c.startUrl, "Ada")]), () => site.check(instance));
    assert.deepEqual([good.pass, good.reason, good.crashed, good.timedOut], [true, "ok", false, false]);
    assert.ok(good.browserMs > 0);

    const again = site.prepare("Ada");
    const wrong = await runOnce(environment, { sdkPath }, again, createScriptedAgent((c) => [solve(c.spaceName, c.startUrl, "Bob")]), () => site.check(again));
    assert.deepEqual([wrong.pass, wrong.reason], [false, "not_saved"]);
  } finally {
    await site.stop();
  }
});

test("the model agent loops until DONE and its usage is counted", { skip }, async () => {
  const site = createEchoSite();
  await site.start();
  const instance = site.prepare("Grace");
  const seen: string[] = [];
  const model = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const messages = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages;
      seen.push(messages.at(-1)?.content ?? "");
      const spaceName = /Task space name: (\S+)/.exec(messages[1]?.content ?? "")?.[1] ?? "";
      const content = messages.length === 2 ? "```js\n" + solve(spaceName, instance.startUrl, "Grace") + "console.log('saved')\n```" : "DONE";
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1000, completion_tokens: 50 } }));
    });
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  try {
    const agent = createModelAgent({
      baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
      apiKey: "test",
      model: "fixture",
      maxRounds: 5,
      maxOutputChars: 4000,
    });
    const record = await runOnce(environment, { sdkPath }, instance, agent, () => site.check(instance));
    assert.equal(record.pass, true);
    assert.deepEqual([record.modelCalls, record.inputTokens, record.outputTokens], [2, 2000, 100]);
    assert.match(seen[1] ?? "", /saved/);
  } finally {
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await site.stop();
  }
});

test("a run that exceeds the time limit is recorded as timed out and failed", { skip }, async () => {
  const site = createEchoSite();
  await site.start();
  try {
    const instance = { ...site.prepare("Ada"), timeoutMs: 1500 };
    const slow = createScriptedAgent(() => ["await new Promise((resolve) => setTimeout(resolve, 10000));"]);
    const record = await runOnce(environment, { sdkPath }, instance, slow, () => site.check(instance));
    assert.deepEqual([record.pass, record.reason, record.timedOut], [false, "timeout", true]);
  } finally {
    await site.stop();
  }
});

test("a stalled model endpoint ends the run at the time limit", { skip }, async () => {
  const site = createEchoSite();
  await site.start();
  const stalled = createServer(() => {});
  await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
  try {
    const instance = { ...site.prepare("Ada"), timeoutMs: 1000 };
    const agent = createModelAgent({ baseUrl: `http://127.0.0.1:${(stalled.address() as AddressInfo).port}/v1`, apiKey: "k", model: "m", maxRounds: 3, maxOutputChars: 100 });
    const record = await runOnce(environment, { sdkPath }, instance, agent, () => site.check(instance));
    assert.deepEqual([record.pass, record.reason, record.timedOut], [false, "timeout", true]);
  } finally {
    stalled.closeAllConnections();
    await new Promise<void>((resolve) => stalled.close(() => resolve()));
    await site.stop();
  }
});

test("submitted code does not see the evaluator's environment", { skip }, async () => {
  const site = createEchoSite();
  await site.start();
  process.env.MODEL_API_KEY = "secret-for-test";
  try {
    const instance = site.prepare("Ada");
    let seen = "";
    const agent = {
      async run(context: { exec(script: string): Promise<{ stdout: string }> }) {
        seen = (await context.exec("console.log('key=' + String(process.env.MODEL_API_KEY))")).stdout;
        return { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
      },
    };
    await runOnce(environment, { sdkPath }, instance, agent, () => site.check(instance));
    assert.match(seen, /key=undefined/);
  } finally {
    delete process.env.MODEL_API_KEY;
    await site.stop();
  }
});

test("layers take turns on every attempt and the first place rotates", { skip, timeout: 120_000 }, async () => {
  const site = createEchoSite();
  await site.start();
  try {
    // Each attempt is its own instance: the name to save comes from the instruction of that attempt.
    const agent = createScriptedAgent((c) => [solve(c.spaceName, c.startUrl, /Save the name (.+)\.$/.exec(c.instruction)?.[1] ?? "")]);
    const order: string[] = [];
    const results = await runSuites(
      environment,
      [{ label: "a", sdkPath }, { label: "b", sdkPath }],
      [{ site, seed: "Ada", agent }, { site, seed: "Ada", agent }],
      2,
      (label, _taskId, attempt) => order.push(`${label}${attempt}`),
    );
    assert.deepEqual(order, ["a0", "b0", "b1", "a1", "b0", "a0", "a1", "b1"]);
    assert.deepEqual(results.map((perLayer) => perLayer.map((task) => task.runs.map((run) => run.pass))), [[[true, true], [true, true]], [[true, true], [true, true]]]);
  } finally {
    await site.stop();
  }
});
