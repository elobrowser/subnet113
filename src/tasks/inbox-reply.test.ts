import assert from "node:assert/strict";
import { createInboxReplySite } from "./inbox-reply.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function open(c: Client, i: TaskInstance, mistake = "") {
  const [, sender, subject, reply] = i.instruction.match(/from (.+?) with the subject “(.+?)”. Reply with exactly “(.+?)”/)!;
  const messages = [...(await c.page("/")).matchAll(/<article>(.*?)<\/article>/g)].map(m => ({
    sender: capture(m[1]!, /<p>From (.+?)</), subject: capture(m[1]!, /<a [^>]+>(.+?)</), path: capture(m[1]!, /href="([^"]+)"/),
  }));
  assert.ok(messages.length >= 8 && messages.length <= 12);
  assert.equal(messages.filter(m => m.sender === sender).length, 2);
  assert.equal(messages.filter(m => m.subject === subject).length, 2);
  const { path } = messages.find(m => (m.sender === sender) === (mistake !== "sender") && (m.subject === subject) === (mistake !== "subject"))!;
  assert.match(await c.page(path), /Send reply/);
  return { path, reply: reply! };
}

suite(createInboxReplySite, {
  async "send exactly one reply"(c, i, check) {
    const { path, reply } = await open(c, i); check("no_reply"); await c.page(path, { reply }); check("ok");
    await c.page(path, { reply }); check("multiple_replies");
  },
  async "sender alone is ambiguous"(c, i, check) {
    const { path, reply } = await open(c, i, "subject"); await c.page(path, { reply }); check("replied_to_wrong_message");
  },
  async "subject alone is ambiguous"(c, i, check) {
    const { path, reply } = await open(c, i, "sender"); await c.page(path, { reply }); check("replied_to_wrong_message");
  },
  async "sentence must be exact"(c, i, check) {
    const { path, reply } = await open(c, i); await c.page(path, { reply: reply + " " }); check("wrong_text");
  },
});
