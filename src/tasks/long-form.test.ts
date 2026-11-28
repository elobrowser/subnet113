import assert from "node:assert/strict";
import { createLongFormSite } from "./long-form.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function review(c: Client, i: TaskInstance, wrong = false) {
  const details = capture(i.instruction, /details: (.+) Review it/);
  const values = Object.fromEntries(details.split("; ").map(pair => pair.split(": ")));
  const payload = (fields: Record<string, string>) => Object.fromEntries(Object.entries(fields)
    .filter(([key, label]) => key !== "updates" || values[label] === "Yes")
    .map(([key, label]) => [key, values[label]]));
  assert.match(await c.page("/"), /Application reference/);
  const first = payload({ first: "First name", last: "Last name", email: "Email", city: "Home city", reference: "Application reference" });
  if (wrong) first.city = "Different city";
  const preferences = await c.page("/", first);
  assert.match(preferences, /Workshop preferences/);
  const review = await c.page("/preferences", payload({ workshop: "Workshop", date: "Start date", time: "Session", level: "Experience", updates: "Email updates", notes: "Learning goal" }));
  assert.match(review, /Submit application/);
}

suite(createLongFormSite, {
  async "one correct application"(c, i, check) { await review(c, i); await c.page("/submit", {}); check("ok"); },
  async "wrong field"(c, i, check) { await review(c, i, true); await c.page("/submit", {}); check("field_mismatch"); },
  async "review alone is insufficient"(c, i, check) { await review(c, i); check("no_submission"); },
  async "duplicate submission"(c, i, check) {
    await review(c, i); await c.page("/submit", {}); await c.page("/submit", {}); check("multiple_submissions");
  },
});
