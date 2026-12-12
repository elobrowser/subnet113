import assert from "node:assert/strict";
import { test } from "node:test";
import type { SiteTransport } from "./site.ts";
import type { TaskInstance, TaskSite } from "./types.ts";

export function capture(text: string, pattern: RegExp): string {
  const match = pattern.exec(text);
  assert.ok(match?.[1], `Missing ${pattern} in ${text.slice(0, 240)}`);
  return match[1];
}

function inMemory(site: TaskSite): SiteTransport {
  assert.ok("startInMemory" in site && typeof site.startInMemory === "function");
  return site.startInMemory();
}

export class Client {
  origin: string;
  cookie = "";

  readonly transport: SiteTransport;

  constructor(start: string, transport: SiteTransport) {
    this.transport = transport;
    this.origin = new URL(start).origin;
  }

  async request(path: string, data?: Record<string, string>): Promise<Response> {
    const response = this.transport(new URL(path, this.origin), data ? "POST" : "GET", new URLSearchParams(data), this.cookie);
    const cookie = response.headers.get("set-cookie");
    if (cookie) this.cookie = cookie.split(";")[0]!;
    return response;
  }

  async page(path: string, data?: Record<string, string>): Promise<string> {
    const response = await this.request(path, data);
    if (response.status === 303) {
      await response.text();
      return this.page(response.headers.get("location")!);
    }
    assert.equal(response.status, 200);
    const html = await response.text();
    if (html.includes("<dialog")) return this.page("/dismiss", {});
    if (html.includes("fetch('/content.json'")) {
      const fragment = await this.request("/content.json" + new URL(path, this.origin).search);
      assert.equal(fragment.status, 200);
      const content: { html: string } = await fragment.json();
      return content.html;
    }
    return html;
  }
}

type Flow = (c: Client, instance: TaskInstance, check: (reason: string) => void) => Promise<void>;

export function suite(create: () => TaskSite, flows: Record<string, Flow>) {
  test("replay is byte-identical and a new seed changes instructions and selectors", async t => {
    const site = create();
    const transport = inMemory(site);
    t.after(() => site.stop());
    async function snapshot(seed: string) {
      const instance = site.prepare(seed);
      const client = new Client(instance.startUrl, transport);
      const html = await (await client.request("/")).text();
      const content = await (await client.request("/content.json")).text();
      return { instance, html, content, css: capture(html, /class="([^"]+)"/) };
    }
    const first = await snapshot("rowan");
    assert.deepEqual(await snapshot("rowan"), first);
    const second = await snapshot("cedar");
    assert.notEqual(first.css, second.css);
    assert.notEqual(first.instance.instruction, second.instance.instruction);
    assert.notEqual(first.content, second.content);
  });
  for (const [name, flow] of Object.entries(flows)) {
    test(name, async t => {
      const site = create();
      const transport = inMemory(site);
      t.after(() => site.stop());
      const instance = site.prepare("brook");
      await flow(new Client(instance.startUrl, transport), instance, reason =>
        assert.deepEqual(site.check(instance), { pass: reason === "ok", reason }));
      const verdict = site.check(instance);
      site.prepare(instance.seed);
      if (verdict.pass) assert.equal(site.check(instance).pass, false);
    });
  }
}
