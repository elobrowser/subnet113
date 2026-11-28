import assert from "node:assert/strict";
import { createAccountSettingsSite } from "./account-settings.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function save(c: Client, i: TaskInstance, mistake = "") {
  const changes = Object.fromEntries(capture(i.instruction, /settings: (.+)\. Save/).split("; ").map(pair => pair.split(": ")));
  const pages = [...(await c.page("/")).matchAll(/href="([^"]+)"/g)].map(m => m[1]!);
  assert.equal(pages.length, 3);
  let madeMistake = false;
  for (const path of pages) {
    const html = await c.page(path);
    const fields: Record<string, string[]> = path === "/profile" ? { display: ["Display name", capture(html, /name="display" type="text" value="([^"]+)"/)],
      zone: ["Time zone", capture(html, /<option selected>([^<]+)/)] }
      : path === "/privacy" ? { visibility: ["Profile visibility", capture(html, /value="([^"]+)" checked/)] }
      : Object.fromEntries([["email", "Email updates"], ["digest", "Weekly digest"], ["alerts", "Event alerts"]].map(([key, label]) =>
        [key, [label, html.includes('name="' + key + '" value="On" checked') ? "On" : "Off"]]));
    const data: Record<string, string> = {};
    let changed = false;
    for (const [key, [label, initial]] of Object.entries(fields)) {
      let value = changes[label!] ?? initial!;
      if (!madeMistake && mistake === "skip" && label! in changes) {
        value = initial!;
        madeMistake = true;
      } else if (!madeMistake && mistake === "extra" && !(label! in changes)) {
        if (path === "/notifications") value = initial === "On" ? "Off" : "On";
        else if (key === "display") value = "Another name";
        else if (key === "zone") value = capture(html, /<option>([^<]+)/);
        else value = capture(html, /name="visibility" value="([^"]+)" required/);
        madeMistake = true;
      }
      if (value !== initial) changed = true;
      if (value !== "Off") data[key] = value;
    }
    if (changed) await c.page(path, data);
  }
}

suite(createAccountSettingsSite, {
  async "save exactly the named settings"(c, i, check) { await save(c, i); check("ok"); },
  async "leave one requested value unchanged"(c, i, check) { await save(c, i, "skip"); check("setting_not_changed"); },
  async "also change an unrelated setting"(c, i, check) { await save(c, i, "extra"); check("unrelated_setting_changed"); },
});
