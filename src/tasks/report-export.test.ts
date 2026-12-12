import assert from "node:assert/strict";
import { createReportExportSite } from "./report-export.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function reports(c: Client, i: TaskInstance) {
  assert.match(await c.page("/"), /Password/);
  const dashboard = await c.page("/login", { user: capture(i.instruction, /username “([^”]+)”/), password: capture(i.instruction, /password “([^”]+)”/) });
  assert.match(dashboard, />Reports</);
  const html = await c.page("/reports");
  assert.match(html, />Export</);
  const category = capture(i.instruction, /export the “([^”]+)”/);
  const other = [...html.matchAll(/<option>([^<]+)<\/option>/g)].map(m => m[1]!).find(v => v !== category)!;
  return { params: { category, from: capture(i.instruction, /from ([\d-]+)/), to: capture(i.instruction, /through ([\d-]+)/) }, other };
}

suite(createReportExportSite, {
  async "last export wins"(c, i, check) {
    const { params, other } = await reports(c, i);
    await c.page("/export", { ...params, category: other }); await c.page("/export", params); check("ok");
  },
  async "wrong range"(c, i, check) {
    const { params } = await reports(c, i); await c.page("/export", { ...params, from: "2020-01-01" }); check("wrong_range");
  },
  async "wrong category"(c, i, check) {
    const { params, other } = await reports(c, i); await c.page("/export", { ...params, category: other }); check("wrong_category");
  },
  async "login and session are required"(c, i, check) {
    assert.equal((await c.request("/login", { user: "unknown", password: "invalid" })).status, 401);
    check("not_logged_in");
    const { params } = await reports(c, i);
    await new Client(i.startUrl, c.transport).page("/export", params);
    check("no_export");
  },
});
