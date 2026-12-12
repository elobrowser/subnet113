#!/usr/bin/env node
/**
 * Validator.
 *
 * On chain:   node src/cli/validator.ts --network N --netuid U --wallet W --hotkey H [--once] [--dry-run]
 * Local test: node src/cli/validator.ts --local-entries entries.json [--round-seed s]
 *             entries.json: [{ "uid", "commitBlock", "fingerprint", "sdkPath" }], already built bundles
 *
* The screen only removes entries that fail or are clearly slower (below 0.8 of the baseline: on the real browser
 * an identical entry scored between 0.88 and 1.00 in single-run passes of this size).
 *
 * Each round: read what miners published, fetch and build what is new, screen, measure, apply
 * the scoring rules, set weights. State between rounds is kept per chain, subnet, browser and
 * agent (leader and the archives already judged).
 *
 * On Linux submitted code is built and run in the sandbox (src/sandbox), together with the browser:
 * the real one when --elo-app (or ELO_APP_DIR) names the folder of its Linux build. Elsewhere there
 * is no sandbox around the real browser: the validator then refuses to fetch and run submissions
 * from the chain unless --unsafe-no-sandbox is given. It never sets weights from stand-in timings. The model agent reads MODEL_BASE_URL, MODEL_API_KEY, MODEL_NAME.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chainEntries, chainInfo, setWeights } from "../chain/bridge.ts";
import { createModelAgent } from "../runner/agent.ts";
import type { Agent } from "../runner/agent.ts";
import { leftovers } from "../runner/leftovers.ts";
import type { Environment } from "../runner/run.ts";
import { appCommand, sandboxAvailable } from "../sandbox/box.ts";
import { DEFAULT_PARAMS, weights as weightsFor } from "../scoring/scoring.ts";
import { fingerprint } from "../submission/archive.ts";
import { BENCHMARK_VERSION, families } from "../tasks/index.ts";
import { BASELINE_COMMIT, BASELINE_FINGERPRINT, BASELINE_HOTKEY, ROUND_BLOCKS, ROUND_ORIGIN_BLOCK, baselineRepoDir, baselineSdkPath } from "../validator/baseline.ts";
import { collect, pushCollection, writeLeader } from "../validator/collection.ts";
import { acceptGithubInvitations, fetchArchiveOverHttps, intake } from "../validator/intake.ts";
import type { Candidate, ChainEntry, Rejection } from "../validator/intake.ts";
import { EMPTY_STANDING, evaluateRound, settled } from "../validator/round.ts";
import type { StoredStanding } from "../validator/round.ts";

const { values } = parseArgs({
  options: {
    network: { type: "string" },
    netuid: { type: "string" },
    wallet: { type: "string" },
    hotkey: { type: "string" },
    "wallet-path": { type: "string" },
    "local-entries": { type: "string" },
    "github-token-file": { type: "string" },
    "round-seed": { type: "string", default: "local" },
    state: { type: "string" },
    browser: { type: "string", default: process.platform === "linux" ? "standin" : "real" },
    "screen-per-family": { type: "string", default: "1" },
    "per-family": { type: "string", default: "5" },
    repeats: { type: "string", default: "5" },
    agent: { type: "string", default: "scripted" },
    "round-blocks": { type: "string", default: String(ROUND_BLOCKS) },
    "origin-block": { type: "string", default: ROUND_ORIGIN_BLOCK === null ? undefined : String(ROUND_ORIGIN_BLOCK) },
    once: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    "unsafe-no-sandbox": { type: "boolean", default: false },
    "elo-app": { type: "string", default: process.env.ELO_APP_DIR },
    "local-archives": { type: "string" },
    collection: { type: "string" },
  },
});
if (values.browser !== "standin" && values.browser !== "real") throw new Error("--browser must be standin or real");
if (!existsSync(baselineSdkPath)) throw new Error("baseline not built: run scripts/build-baseline.sh");
const local = values["local-entries"];
const dryRun = values["dry-run"];
if (!local && !(values.network && values.netuid && values.wallet && values.hotkey)) {
  throw new Error("give --network --netuid --wallet --hotkey, or --local-entries for a local test");
}
/** A chain on this machine is a test chain: the only place where stand-in timings may set weights. */
const testChain = /^(local|wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?)$/.test(values.network ?? "");
if (!local && values.browser === "standin" && !dryRun && !testChain) {
  throw new Error("stand-in timings must not set weights: use the real browser, or add --dry-run");
}
const appDir = values.browser === "real" && values["elo-app"] ? resolve(values["elo-app"]) : undefined;
if (appDir && !sandboxAvailable()) throw new Error("--elo-app puts the browser in the sandbox, which runs on Linux only");
if (appDir && !appCommand(appDir).every((path) => existsSync(path))) throw new Error(`--elo-app: ${appDir} is not a Linux build of the browser app`);
if (!local && values.browser === "real" && !appDir && !values["unsafe-no-sandbox"]) {
  throw new Error(
    "without --elo-app (Linux) the real browser is not sandboxed: submitted code would run under this account, next to the wallet. " +
      "Give --elo-app <folder of the browser's Linux build>, or run on a machine that holds nothing else and pass --unsafe-no-sandbox to accept that.",
  );
}

let fullAgent: Agent | null = null;
if (values.agent === "model") {
  const { MODEL_BASE_URL, MODEL_API_KEY, MODEL_NAME } = process.env;
  if (!MODEL_BASE_URL || !MODEL_API_KEY || !MODEL_NAME) throw new Error("--agent model needs MODEL_BASE_URL, MODEL_API_KEY and MODEL_NAME");
  fullAgent = createModelAgent({ baseUrl: MODEL_BASE_URL, apiKey: MODEL_API_KEY, model: MODEL_NAME, maxRounds: 15, maxOutputChars: 12_000 });
} else if (values.agent !== "scripted") throw new Error("--agent must be scripted or model");

/** State applies to one chain, subnet, round schedule, browser, agent, baseline and benchmark (version and size); anything else starts fresh. */
const scope = [
  local ? "local" : values.network,
  local ? "-" : values.netuid,
  local ? "-" : `rounds${values["origin-block"]}+${values["round-blocks"]}`,
  appDir ? "real-sandboxed" : values.browser,
  values.agent,
  BASELINE_COMMIT,
  `bench${BENCHMARK_VERSION}`,
  `${Object.keys(families).length}x${values["per-family"]}x${values.repeats}`,
].join("|");
const stateFile = values.state ?? `.work/validator-state-${scope.replace(/[^A-Za-z0-9.-]+/g, "_")}.json`;

interface State extends StoredStanding {
  scope: string;
  lastRoundSeed: string | null;
  /** Hotkey of each uid we reward, as seen when it was judged. A uid that changes hands loses the reward. */
  hotkeys: Record<string, string>;
}

function loadState(): State {
  const fresh: State = { ...EMPTY_STANDING, scope, lastRoundSeed: null, hotkeys: {} };
  if (!existsSync(stateFile)) return fresh;
  const stored = JSON.parse(readFileSync(stateFile, "utf8")) as State;
  return stored.scope === scope ? stored : fresh;
}

/** Drop a title or a decaying share whose uid no longer belongs to the same miner. */
function dropStale(state: State, entries: ChainEntry[]): void {
  const sameMiner = (uid: number) => entries.some((entry) => entry.uid === uid && entry.hotkey === state.hotkeys[String(uid)]);
  // A holder who publishes a newer archive keeps the title with the old one until something beats it.
  if (state.leader && !sameMiner(state.leader.uid)) state.leader = null;
  if (state.previous && !sameMiner(state.previous.uid)) state.previous = null;
}

function currentWeights(state: State, ownerUid: number): Map<number, number> {
  const leader = state.leader ? { ...state.leader, results: [] } : null;
  return weightsFor({ leader, previous: state.previous }, ownerUid, Date.now(), DEFAULT_PARAMS);
}

// For tests on a local chain: take archives from a directory, by the last part of their address, instead of downloading.
/** With a token, repositories that miners shared with its GitHub account can be downloaded as well as public ones. */
const githubToken = values["github-token-file"] ? readFileSync(resolve(values["github-token-file"]), "utf8").trim() : undefined;
const archiveDir = values["local-archives"];
if (archiveDir && !testChain) throw new Error("--local-archives is only for a test chain on this machine");
const download = archiveDir
  ? async (url: string) => readFileSync(resolve(archiveDir, new URL(url).pathname.split("/").pop() ?? ""))
  : (url: string) => fetchArchiveOverHttps(url, githubToken);
/** Archives downloaded in this round, by fingerprint: the measured ones go into the collection. */
const downloaded = new Map<string, Buffer>();
const collection = values.collection ? resolve(values.collection) : undefined;
const fetchArchive = async (url: string) => {
  const archive = await download(url);
  if (collection) downloaded.set(fingerprint(archive), archive);
  return archive;
};

/** The collection is a record, not part of the measurement: a failure is logged and made up for on a later pass. */
function updateCollection(round: number, write: () => void): void {
  if (!collection) return;
  try {
    write();
    if (!dryRun) pushCollection(collection, round);
  } catch (error) {
    process.stderr.write(`collection not updated: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

function leaderOf(state: State, fallbackUid: number, baselineRegistered: boolean) {
  return state.leader
    ? { uid: state.leader.uid, hotkey: state.hotkeys[String(state.leader.uid)] ?? "", fingerprint: state.leader.fingerprint, baseline: false }
    : { uid: fallbackUid, hotkey: baselineRegistered ? BASELINE_HOTKEY : "", fingerprint: BASELINE_FINGERPRINT, baseline: true };
}

const environment: Environment = { browser: values.browser, trustedSdkPath: baselineSdkPath, appDir };
if (values.browser === "real") {
  const found = await leftovers(environment, { sdkPath: baselineSdkPath });
  if (found.length > 0) {
    throw new Error(`this browser carries data from one run into the next (${found.join(", ")}), so its measurements cannot be trusted. Nothing was measured.`);
  }
}
const chain = { network: values.network ?? "", netuid: Number(values.netuid ?? 0) };
const who = { wallet: values.wallet ?? "", hotkey: values.hotkey ?? "", walletPath: values["wallet-path"] };
const sites = Object.values(families).map((create) => create());
for (const site of sites) await site.start();

/**
 * The chain limits how often weights may be set. A refusal is not a failure of the round: the
 * standing is already saved and the next pass of the loop sets the weights again.
 */
async function trySetWeights(weights: Map<number, number>): Promise<unknown> {
  try {
    return await setWeights(chain, who, weights);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`weights not set, will retry: ${message}\n`);
    return { ok: false, error: message };
  }
}

async function round(): Promise<boolean> {
  const state = loadState();
  let roundSeed = values["round-seed"];
  let ownerUid = 0;
  let candidates: Candidate[];
  let rejections: Rejection[] = [];
  let onChain: { index: number; firstBlock: number; entries: ChainEntry[]; baselineRegistered: boolean } | null = null;
  downloaded.clear();
  if (local) {
    const done = settled(state);
    candidates = (JSON.parse(readFileSync(local, "utf8")) as Candidate[]).filter((entry) => !done.has(entry.fingerprint));
  } else {
    if (values["origin-block"] === undefined) throw new Error("the block the rounds are counted from is not set yet: pass --origin-block");
    const info = await chainInfo(chain, Number(values["round-blocks"]), Number(values["origin-block"]), BASELINE_HOTKEY);
    // With no title holder the miner reward goes to the miner that stands for the baseline; the subnet owner only if it is not registered.
    ownerUid = info.baselineUid ?? info.ownerUid;
    if (info.roundSeed === state.lastRoundSeed) {
      // Same round: nothing is measured again. Weights are refreshed from the standing, after
      // checking at the chain head that the rewarded uids still belong to the same miners.
      dropStale(state, await chainEntries(chain));
      writeFileSync(stateFile, JSON.stringify(state, null, 2));
      updateCollection(info.roundIndex, () => writeLeader(collection as string, info.roundIndex, leaderOf(state, ownerUid, info.baselineUid !== null)));
      if (!dryRun) await trySetWeights(currentWeights(state, ownerUid));
      return false;
    }
    if (info.roundIndex === 0) {
      // The opening round: nothing is measured, the baseline miner holds the reward.
      state.lastRoundSeed = info.roundSeed;
      writeFileSync(stateFile, JSON.stringify(state, null, 2));
      process.stdout.write(`${JSON.stringify({ roundSeed: info.roundSeed, opening: true, weights: Object.fromEntries(currentWeights(state, ownerUid)) }, null, 2)}\n`);
      if (!dryRun) await trySetWeights(currentWeights(state, ownerUid));
      return false;
    }
    roundSeed = info.roundSeed;
    // Every validator reads the list as of the round's first block; later publications wait for the next round.
    const entries = await chainEntries(chain, info.roundStartBlock);
    // A failure here ends the pass and the round is tried again: a shared repository must not be read as missing.
    if (githubToken) await acceptGithubInvitations(githubToken);
    dropStale(state, entries);
    onChain = { index: info.roundIndex, firstBlock: info.roundStartBlock, entries, baselineRegistered: info.baselineUid !== null };
    ({ candidates, rejections } = await intake(entries, { repoDir: baselineRepoDir, commit: BASELINE_COMMIT }, resolve(".work/builds"), fetchArchive, settled(state), state.leader?.uid));
    // Only archives that were accepted are kept for the collection.
    for (const mark of [...downloaded.keys()]) if (!candidates.some((candidate) => candidate.fingerprint === mark)) downloaded.delete(mark);
    for (const candidate of candidates) {
      const hotkey = entries.find((entry) => entry.uid === candidate.uid)?.hotkey;
      if (hotkey) state.hotkeys[String(candidate.uid)] = hotkey;
    }
  }
  const result = await evaluateRound(
    environment,
    baselineSdkPath,
    candidates,
    state,
    {
      roundSeed,
      sites,
      screenPerFamily: Number(values["screen-per-family"]),
      fullPerFamily: Number(values["per-family"]),
      repeats: Number(values.repeats),
      fullAgent,
      screenMinSpeedup: 0.8,
    },
    ownerUid,
    Date.now(),
    DEFAULT_PARAMS,
    (label, taskId, attempt, record) =>
      process.stderr.write(`${label} ${taskId} #${attempt + 1} ${record.pass ? "pass" : `FAIL ${record.reason}`} ${Math.round(record.browserMs)} ms\n`),
  );
  const rewarded = [result.standing.leader?.uid, result.standing.previous?.uid].filter((uid) => uid !== undefined).map(String);
  const next: State = {
    ...result.standing,
    scope,
    lastRoundSeed: local ? null : roundSeed,
    hotkeys: Object.fromEntries(Object.entries(state.hotkeys).filter(([uid]) => rewarded.includes(uid))),
  };
  // Measuring took a while: a rewarded uid may belong to somebody else by now. Look again at the chain head before any weight is set.
  if (!local) {
    const head = await chainEntries(chain);
    const crowned = next.leader?.uid;
    dropStale(next, head);
    // A newcomer that took the title and is gone already must not cost the holder it beat its place.
    if (crowned !== undefined && !next.leader && state.leader && state.leader.uid !== crowned) {
      next.leader = state.leader;
      next.previous = state.previous;
      next.hotkeys = { ...state.hotkeys, ...next.hotkeys };
      dropStale(next, head);
    }
  }
  writeFileSync(stateFile, JSON.stringify(next, null, 2));
  if (onChain) {
    const { index, firstBlock, entries, baselineRegistered } = onChain;
    updateCollection(index, () => {
      const submissions = result.verdicts.map((verdict) => ({
        ...verdict,
        hotkey: entries.find((entry) => entry.uid === verdict.uid)?.hotkey ?? "",
        commitBlock: candidates.find((candidate) => candidate.uid === verdict.uid)?.commitBlock ?? 0,
      }));
      const incumbent = state.leader
        ? { uid: state.leader.uid, fingerprint: state.leader.fingerprint, keptLead: next.leader?.fingerprint === state.leader.fingerprint }
        : null;
      collect(
        collection as string,
        { round: index, firstBlock, seed: roundSeed, baselineCommit: BASELINE_COMMIT, leader: leaderOf(next, ownerUid, baselineRegistered), incumbent, submissions, rejected: rejections },
        submissions.flatMap((item) => downloaded.get(item.fingerprint) ?? []),
      );
    });
  }
  const weights = local ? result.weights : currentWeights(next, ownerUid);
  let weightsSet: unknown = "not set (local test)";
  if (!local) weightsSet = dryRun ? "not set (--dry-run)" : await trySetWeights(weights);
  process.stdout.write(
    `${JSON.stringify(
      {
        roundSeed,
        baseline: result.baseline,
        rejected: rejections,
        verdicts: result.verdicts,
        leader: next.leader?.uid ?? null,
        weights: Object.fromEntries(weights),
        weightsSet,
      },
      null,
      2,
    )}\n`,
  );
  return true;
}

try {
  if (local || values.once) await round();
  else {
    for (;;) {
      try {
        if (!(await round())) await sleep(20 * 60_000);
      } catch (error) {
        process.stderr.write(`round failed: ${error instanceof Error ? error.message : String(error)}\n`);
        await sleep(60_000);
      }
    }
  }
} finally {
  for (const site of sites) await site.stop();
}
