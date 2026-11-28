import assert from "node:assert/strict";
import { sandboxAvailable } from "../sandbox/box.ts";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PARAMS } from "../scoring/scoring.ts";
import { fingerprint, packDirectory, commitmentValue } from "../submission/archive.ts";
import { createSite } from "../tasks/index.ts";
import { fetchArchiveOverHttps, intake, isPrivateAddress } from "./intake.ts";
import { EMPTY_STANDING, evaluateRound, settled } from "./round.ts";
import type { RoundPlan } from "./round.ts";

const work = fileURLToPath(new URL("../../.work", import.meta.url));
const repoDir = `${work}/baseline`;
const fast = `${repoDir}/package/elo-browser/dist/out/index.js`;
const skip = !sandboxAvailable() ? "the stand-in browser and its sandbox run on Linux only" : existsSync(fast) ? false : "baseline not built (scripts/build-baseline.sh)";
const environment = { browser: "standin" as const };

/** A bundle that behaves like the baseline but starts 300 ms later on every script. */
function slowBundle(): string {
  const path = `${work}/test-slow/index.js`;
  mkdirSync(dirname(path), { recursive: true });
  cpSync(`${dirname(fast)}/elo-browser`, `${dirname(path)}/elo-browser`, { recursive: true });
  writeFileSync(path, `await new Promise((resolve) => setTimeout(resolve, 300));\nawait import(${JSON.stringify(pathToFileURL(fast).href)});\n`);
  return path;
}

test("intake keeps the first publisher of an archive and rejects what cannot be used", { skip }, async () => {
  const archive = packDirectory(`${repoDir}/package/elo-browser`, { baselineCommit: "975690a", license: "MIT" });
  const value = commitmentValue(archive, "https://files.example/a.tgz");
  const { candidates, rejections } = await intake(
    [
      { uid: 4, hotkey: "d", commitBlock: 50, value: "hello" },
      { uid: 3, hotkey: "c", commitBlock: 30, value },
      { uid: 2, hotkey: "b", commitBlock: 20, value },
      { uid: 5, hotkey: "e", commitBlock: 60, value: `elo1 https://files.example/missing.tgz ${"1".repeat(64)}` },
      // Names the same archive earlier than its author, and serves nothing: must not push the author out.
      { uid: 1, hotkey: "a", commitBlock: 10, value: commitmentValue(archive, "https://files.example/nothing.tgz") },
    ],
    { repoDir, commit: "975690a" },
    `${work}/test-intake`,
    async (url) => {
      if (url.endsWith("a.tgz")) return archive;
      throw new Error("not found");
    },
  );
  assert.deepEqual(candidates.map((candidate) => [candidate.uid, candidate.fingerprint]), [[2, fingerprint(archive)]]);
  assert.deepEqual(
    rejections.map((rejection) => [rejection.uid, rejection.reason.split(",")[0]]),
    [
      [1, "could not be fetched: not found"],
      [3, "same archive as uid 2"],
      [4, "published value is not a submission"],
      [5, "could not be fetched: not found"],
    ],
  );
});

test("a round screens out a slower entry, crowns a faster one and keeps it next round", { skip, timeout: 240_000 }, async () => {
  const slow = slowBundle();
  const sites = [createSite("long-form"), createSite("research-answer")];
  for (const site of sites) await site.start();
  const plan = (roundSeed: string): RoundPlan => ({ roundSeed, sites, screenPerFamily: 1, fullPerFamily: 3, repeats: 1, fullAgent: null, screenMinSpeedup: 0.98 });
  try {
    // Baseline is the real agent layer; the entry is slower: it never reaches the full stage.
    const first = await evaluateRound(environment, fast, [{ uid: 5, commitBlock: 10, fingerprint: "s".repeat(64), sdkPath: slow }], EMPTY_STANDING, plan("r1"), 0, 1000, DEFAULT_PARAMS);
    assert.deepEqual(first.verdicts.map((verdict) => [verdict.uid, verdict.outcome]), [[5, "screened_out"]]);
    assert.deepEqual([...first.weights], [[0, 1]]);
    assert.deepEqual(first.standing.judged, [{ fingerprint: "s".repeat(64), relativeTo: "baseline" }]);

    // Baseline is the slowed agent layer; the entry is clearly faster: it takes the title.
    const entry = { uid: 7, commitBlock: 20, fingerprint: "f".repeat(64), sdkPath: fast };
    const second = await evaluateRound(environment, slow, [entry], EMPTY_STANDING, plan("r2"), 0, 2000, DEFAULT_PARAMS);
    assert.deepEqual(second.verdicts.map((verdict) => [verdict.uid, verdict.outcome]), [[7, "leader"]]);
    assert.deepEqual([...second.weights], [[7, 1]]);

    // Next round, new tasks, nothing new submitted: the holder is measured again and stays.
    const third = await evaluateRound(environment, slow, [entry], second.standing, plan("r3"), 0, 3000, DEFAULT_PARAMS);
    assert.deepEqual(third.verdicts, []);
    assert.equal(third.standing.leader?.uid, 7);
    assert.equal(third.standing.leader?.since, 2000);
    assert.deepEqual([...third.weights], [[7, 1]]);
  } finally {
    for (const site of sites) await site.stop();
  }
});

test("a loss against a title holder is reconsidered once the title changes or falls vacant", () => {
  const judged = [
    { fingerprint: "a", relativeTo: "baseline" },
    { fingerprint: "b", relativeTo: "holder-1" },
  ];
  const holder = { uid: 1, commitBlock: 1, fingerprint: "holder-1", sdkPath: "x", since: 0 };
  assert.deepEqual([...settled({ leader: holder, previous: null, judged })].sort(), ["a", "b", "holder-1"]);
  assert.deepEqual([...settled({ leader: null, previous: null, judged })], ["a"]);
  assert.deepEqual([...settled({ leader: { ...holder, fingerprint: "holder-2" }, previous: null, judged })].sort(), ["a", "holder-2"]);
});

test("downloads to non-public addresses are refused", async () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "192.168.0.9", "172.20.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPrivateAddress(address), false, address);
  await assert.rejects(fetchArchiveOverHttps("https://127.0.0.1/a.tgz"), /not public/);
  await assert.rejects(fetchArchiveOverHttps("https://[::1]/a.tgz"), /not public/);
  await assert.rejects(fetchArchiveOverHttps("http://example.org/a.tgz"), /only https/);
});
