import assert from "node:assert/strict";
import { createResearchAnswerSite } from "./research-answer.ts";
import { capture, Client, suite } from "./test-client.ts";

async function research(c: Client, instruction: string) {
  const minimum = Number(capture(instruction, /at least (\d+) GB/));
  const catalogue = await c.page("/");
  const models = [];
  for (const m of catalogue.matchAll(/href="(\/models\/[^"]+)">([^<]+)</g)) {
    const detail = await c.page(m[1]!);
    models.push({ name: m[2]!, memory: Number(capture(detail, /<dd>(\d+) GB/)), price: Number(capture(detail, /<dd>\$(\d+)/)) });
  }
  const eligible = models.filter(m => m.memory >= minimum).sort((a, b) => a.price - b.price);
  assert.ok(eligible.length >= 2 && eligible[0]!.price < eligible[1]!.price);
  assert.match(await c.page("/answer"), /Full model name/);
  return { correct: eligible[0]!.name, wrong: eligible[1]!.name };
}

suite(createResearchAnswerSite, {
  async "submit cheapest qualifying model"(c, i, check) {
    const { correct } = await research(c, i.instruction);
    await c.page("/answer", { answer: "  " + correct.toLowerCase() + "  " }); check("ok");
  },
  async "last answer overrides correct one"(c, i, check) {
    const { correct, wrong } = await research(c, i.instruction);
    await c.page("/answer", { answer: correct }); await c.page("/answer", { answer: wrong }); check("wrong_answer");
  },
  async "research without submitting"(c, i, check) { await research(c, i.instruction); check("no_answer"); },
});
