import assert from "node:assert/strict";
import { sandboxAvailable } from "../sandbox/box.ts";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PARAMS } from "../scoring/scoring.ts";
import { fingerprint, packDirectory, commitmentValue } from "../submission/archive.ts";
import { createSite } from "../tasks/index.ts";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { fetchArchiveOverHttps, intake, isPrivateAddress, onePerColdkey } from "./intake.ts";
import { publishedLine, receiptFor } from "../submission/upload.ts";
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
      { uid: 4, hotkey: "d", coldkey: "owner-d", registeredBlock: 4, commitBlock: 50, value: "hello" },
      { uid: 3, hotkey: "c", coldkey: "owner-c", registeredBlock: 3, commitBlock: 30, value },
      { uid: 2, hotkey: "b", coldkey: "owner-b", registeredBlock: 2, commitBlock: 20, value },
      { uid: 5, hotkey: "e", coldkey: "owner-e", registeredBlock: 5, commitBlock: 60, value: `elo1 https://files.example/missing.tgz ${"1".repeat(64)}` },
      // Names the same archive earlier than its author, and serves nothing: must not push the author out.
      { uid: 1, hotkey: "a", coldkey: "owner-a", registeredBlock: 1, commitBlock: 10, value: commitmentValue(archive, "https://files.example/nothing.tgz") },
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

test("an archive the project keeps is taken by its random id: no fingerprint on chain, the same archive still counts once, and a judged one is not built again", { skip }, async () => {
  const archive = packDirectory(`${repoDir}/package/elo-browser`, { baselineCommit: "975690a", license: "MIT" });
  const held = (id: string) => `https://elobrowser.com/u/${id}.tgz`;
  const line = (id: string) => publishedLine(archive, held(id), receiptFor(id, archive));
  assert.doesNotMatch(line("a".repeat(64)), new RegExp(fingerprint(archive)), "the line for a kept archive must not carry its fingerprint");
  const entries = [
    { uid: 2, hotkey: "b", coldkey: "owner-b", registeredBlock: 2, commitBlock: 20, value: line("a".repeat(64)) },
    { uid: 3, hotkey: "c", coldkey: "owner-c", registeredBlock: 3, commitBlock: 30, value: line("b".repeat(64)) },
    { uid: 4, hotkey: "d", coldkey: "owner-d", registeredBlock: 4, commitBlock: 40, value: line("c".repeat(64)) },
    // An id in the address with another value beside it is an ordinary line: that value has to be the fingerprint.
    { uid: 5, hotkey: "e", coldkey: "owner-e", registeredBlock: 5, commitBlock: 50, value: `elo1 ${held("d".repeat(64))} ${"e".repeat(64)}` },
  ];
  const serve = async (url: string) => {
    if (url === held("c".repeat(64))) throw new Error("download answered 404");
    return archive;
  };
  const { candidates, rejections } = await intake(entries, { repoDir, commit: "975690a" }, `${work}/test-intake`, serve);
  assert.deepEqual(candidates.map((candidate) => [candidate.uid, candidate.fingerprint]), [[2, fingerprint(archive)]]);
  assert.deepEqual(
    rejections.map((rejection) => [rejection.uid, rejection.reason.split(",")[0]]),
    [[3, "same archive as uid 2"], [4, "could not be fetched: download answered 404"], [5, "archive does not match the published fingerprint"]],
  );
  const again = await intake(entries.slice(0, 1), { repoDir, commit: "975690a" }, `${work}/test-intake`, serve, new Set([fingerprint(archive)]));
  assert.deepEqual([again.candidates, again.rejections], [[], []]);
});

test("one miner per coldkey is taken: the one that registered first among those that published", () => {
  const value = (mark: string) => `elo1 https://files.example/${mark}.tgz ${mark.repeat(64)}`;
  const entry = (uid: number, coldkey: string, registeredBlock: number, text = value(String(uid % 10))) => ({ uid, hotkey: `h${uid}`, coldkey, registeredBlock, commitBlock: 1000 - uid, value: text });
  const { kept, rejections } = onePerColdkey([
    entry(7, "x", 300),
    entry(8, "x", 100, "hello"), // registered first but published no submission: does not hold the place
    entry(9, "x", 200),
    entry(3, "y", 500),
    entry(2, "z", 400),
    entry(1, "z", 400),
  ]);
  assert.deepEqual(kept.map((item) => item.uid), [8, 9, 3, 1]);
  assert.deepEqual(rejections, [
    { uid: 7, reason: "same coldkey as uid 9, which registered first: one miner per coldkey is measured" },
    { uid: 2, reason: "same coldkey as uid 1, which registered first: one miner per coldkey is measured" },
  ]);
  // The miner that holds the lead stands for its coldkey, whenever it registered.
  const led = onePerColdkey([entry(7, "x", 300), entry(9, "x", 200), entry(3, "y", 500)], 7);
  assert.deepEqual(led.kept.map((item) => item.uid), [7, 3]);
  assert.deepEqual(led.rejections, [{ uid: 9, reason: "same coldkey as uid 7, which holds the lead: one miner per coldkey is measured" }]);
});

test("a token is sent to GitHub's raw host only, and only after a plain request was refused", async () => {
  const seen: [string, string | undefined][] = [];
  const original = globalThis.fetch;
  // No name is looked up and nothing is requested: the test runs without a network.
  const lookup = dns.lookup;
  dns.lookup = (async () => [{ address: "93.184.215.14", family: 4 }]) as unknown as typeof dns.lookup;
  syncBuiltinESMExports();
  globalThis.fetch = (async (url: string, init?: { headers?: Record<string, string> }) => {
    seen.push([String(url), init?.headers?.authorization]);
    const shared = String(url).includes("/shared/") && init?.headers?.authorization === "token secret";
    return new Response(shared || String(url).includes("/open/") ? "archive" : "no", { status: shared || String(url).includes("/open/") ? 200 : 404 });
  }) as typeof fetch;
  try {
    assert.equal(String(await fetchArchiveOverHttps("https://raw.githubusercontent.com/a/open/c/s.tgz", "secret")), "archive");
    assert.equal(String(await fetchArchiveOverHttps("https://raw.githubusercontent.com/a/shared/c/s.tgz", "secret")), "archive");
    await assert.rejects(fetchArchiveOverHttps("https://raw.githubusercontent.com/a/shared/c/s.tgz"), /answered 404/);
    await assert.rejects(fetchArchiveOverHttps("https://example.com/a/shared/c/s.tgz", "secret"), /answered 404/);
  } finally {
    globalThis.fetch = original;
    dns.lookup = lookup;
    syncBuiltinESMExports();
  }
  assert.deepEqual(seen.map(([url, authorization]) => [new URL(url).hostname, authorization]), [
    ["raw.githubusercontent.com", undefined],
    ["raw.githubusercontent.com", undefined],
    ["raw.githubusercontent.com", "token secret"],
    ["raw.githubusercontent.com", undefined],
    ["example.com", undefined],
  ]);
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
