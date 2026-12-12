/**
 * One evaluation round: a cheap screen that needs no model, then the full measurement for
 * the entries that survive it, then the scoring rules.
 */
import { createHash } from "node:crypto";
import type { Agent } from "../runner/agent.ts";
import { runSuites } from "../runner/run.ts";
import type { Environment, LabelledLayer, PlannedTask } from "../runner/run.ts";
import { gate, judgeRound, rates, speedup, weights } from "../scoring/scoring.ts";
import type { ScoringParams, Standing, TaskResult, Verdict } from "../scoring/scoring.ts";
import { scriptedAgentFor } from "../tasks/solutions.ts";
import type { TaskSite } from "../tasks/types.ts";
import type { Candidate } from "./intake.ts";

/** Every validator derives the same task seeds from the same round seed. */
export function taskSeed(roundSeed: string, stage: string, family: string, index: number): string {
  return createHash("sha256").update(`${roundSeed}\n${stage}\n${family}\n${index}`).digest("hex").slice(0, 16);
}

export interface RoundPlan {
  roundSeed: string;
  /** Started sites, one per task family. */
  sites: TaskSite[];
  screenPerFamily: number;
  fullPerFamily: number;
  repeats: number;
  /** The reference agent for the full stage. Without one the scripted agent is used. */
  fullAgent: Agent | null;
  /** An entry slower than this against the baseline in the screen goes no further. */
  screenMinSpeedup: number;
}

/** Kept between rounds. Timings are never kept: the title holder is measured again every round. */
export interface StoredStanding {
  leader: { uid: number; commitBlock: number; fingerprint: string; sdkPath: string; since: number } | null;
  previous: Standing["previous"];
  /**
   * Archives that were judged and did not take the title, and what they lost against:
   * "baseline" (failed the gate or the screen: final) or the fingerprint of the title holder
   * at the time (to be judged again once the title changes hands or falls vacant).
   */
  judged: Array<{ fingerprint: string; relativeTo: string }>;
}

export const EMPTY_STANDING: StoredStanding = { leader: null, previous: null, judged: [] };

/** Fingerprints that need no new evaluation under the current title holder. */
export function settled(stored: StoredStanding): Set<string> {
  const holder = stored.leader?.fingerprint ?? "baseline";
  const done = stored.judged.filter((item) => item.relativeTo === "baseline" || item.relativeTo === holder).map((item) => item.fingerprint);
  return new Set([...done, ...(stored.leader ? [stored.leader.fingerprint] : [])]);
}

export interface RoundVerdict {
  uid: number;
  fingerprint: string;
  outcome: Verdict["outcome"] | "screened_out";
  detail: string;
  speedupOverBaseline: number | null;
}

export interface RoundResult {
  baseline: ReturnType<typeof rates>;
  verdicts: RoundVerdict[];
  standing: StoredStanding;
  weights: Map<number, number>;
}

export type RunLog = (label: string, taskId: string, attempt: number, record: { pass: boolean; reason: string; browserMs: number }) => void;

function plan(sites: TaskSite[], roundSeed: string, stage: string, perFamily: number, agent: Agent | null): PlannedTask[] {
  return sites.flatMap((site) =>
    Array.from({ length: perFamily }, (_, index) => ({
      site,
      seed: taskSeed(roundSeed, stage, site.family, index),
      agent: agent ?? scriptedAgentFor(site),
    })),
  );
}

export async function evaluateRound(
  environment: Environment,
  baselineSdkPath: string,
  candidates: Candidate[],
  stored: StoredStanding,
  roundPlan: RoundPlan,
  ownerUid: number,
  now: number,
  params: ScoringParams,
  log: RunLog = () => {},
): Promise<RoundResult> {
  const measure = (layers: LabelledLayer[], tasks: PlannedTask[], repeats: number): Promise<TaskResult[][]> =>
    runSuites(environment, layers, tasks, repeats, log);
  const baselineLayer = (label: string): LabelledLayer => ({ label, sdkPath: baselineSdkPath });

  const verdicts: RoundVerdict[] = [];
  const fresh = candidates.filter((candidate) => candidate.fingerprint !== stored.leader?.fingerprint);

  // Stage 1: screen, scripted, one run per task. The baseline and the entries take turns on each task.
  const screenTasks = plan(roundPlan.sites, roundPlan.roundSeed, "screen", roundPlan.screenPerFamily, null);
  const survivors: Candidate[] = [];
  if (fresh.length > 0 && screenTasks.length > 0) {
    const [reference, ...screened] = (await measure(
      [baselineLayer("screen baseline"), ...fresh.map((candidate) => ({ label: `screen uid ${candidate.uid}`, sdkPath: candidate.sdkPath }))],
      screenTasks,
      1,
    )) as [TaskResult[], ...TaskResult[][]];
    for (const [index, candidate] of fresh.entries()) {
      const results = screened[index] as TaskResult[];
      const gated = gate(results, reference, params);
      const ratio = speedup(results, reference, params);
      if (!gated.pass || ratio < roundPlan.screenMinSpeedup) {
        verdicts.push({
          uid: candidate.uid,
          fingerprint: candidate.fingerprint,
          outcome: "screened_out",
          detail: gated.pass ? ratio.toFixed(4) : gated.reason,
          speedupOverBaseline: ratio,
        });
      } else survivors.push(candidate);
    }
  } else survivors.push(...fresh);

  // Stage 2: full measurement of the baseline, the title holder and the survivors, taking turns on the same tasks.
  const fullTasks = plan(roundPlan.sites, roundPlan.roundSeed, "full", roundPlan.fullPerFamily, roundPlan.fullAgent);
  const measured = await measure(
    [
      baselineLayer("baseline"),
      ...(stored.leader ? [{ label: `leader ${stored.leader.uid}`, sdkPath: stored.leader.sdkPath }] : []),
      ...survivors.map((candidate) => ({ label: `uid ${candidate.uid}`, sdkPath: candidate.sdkPath })),
    ],
    fullTasks,
    roundPlan.repeats,
  );
  const baseline = measured.shift() as TaskResult[];
  const before: Standing = { leader: null, previous: stored.previous };
  const byUid = new Map<number, Candidate>();
  if (stored.leader) {
    before.leader = { uid: stored.leader.uid, commitBlock: stored.leader.commitBlock, since: stored.leader.since, results: measured.shift() as TaskResult[] };
  }
  const entries = [];
  for (const [index, candidate] of survivors.entries()) {
    entries.push({ uid: candidate.uid, commitBlock: candidate.commitBlock, results: measured[index] as TaskResult[] });
    byUid.set(candidate.uid, candidate);
  }
  const judged = judgeRound(before, entries, baseline, now, params);
  for (const verdict of judged.verdicts) {
    verdicts.push({ ...verdict, fingerprint: (byUid.get(verdict.uid) as Candidate).fingerprint });
  }

  // The title holder's bundle: the entry that just won, otherwise the stored one (its owner may have lost with a newer entry).
  const tookOver = judged.verdicts.some((verdict) => verdict.outcome === "leader");
  const holder = !judged.standing.leader ? null : tookOver ? (byUid.get(judged.standing.leader.uid) as Candidate) : stored.leader;
  const standing: StoredStanding = {
    leader:
      judged.standing.leader && holder
        ? { uid: holder.uid, commitBlock: holder.commitBlock, fingerprint: holder.fingerprint, sdkPath: holder.sdkPath, since: judged.standing.leader.since }
        : null,
    previous: judged.standing.previous,
    judged: [],
  };
  const holderNow = standing.leader?.fingerprint ?? "baseline";
  const lost = verdicts
    .filter((verdict) => verdict.outcome !== "leader")
    .map((verdict) => ({
      fingerprint: verdict.fingerprint,
      relativeTo: verdict.outcome === "screened_out" || verdict.outcome === "gate_failed" ? "baseline" : holderNow,
    }));
  const kept = stored.judged.filter((item) => !lost.some((other) => other.fingerprint === item.fingerprint) && item.fingerprint !== standing.leader?.fingerprint);
  standing.judged = [...kept, ...lost];
  return { baseline: rates(baseline), verdicts, standing, weights: weights(judged.standing, ownerUid, now, params) };
}
