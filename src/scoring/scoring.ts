/**
 * Scoring rules. Pure functions, no I/O.
 *
 * "Finish correctly first, then fastest": a submission must pass the gate, and is then
 * ranked by one number, its speed-up over the baseline in standard time.
 * Every constant here is a starting value to be calibrated on testnet.
 */

export interface RunRecord {
  pass: boolean;
  /** Wall time spent inside the browser command (agent layer + browser), all rounds added up. */
  browserMs: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  crashed: boolean;
  timedOut: boolean;
}

export interface TaskResult {
  taskId: string;
  timeoutMs: number;
  runs: RunRecord[];
}

export interface ScoringParams {
  /** Model time is not measured. It is derived from usage with these fixed rates. */
  msPerModelCall: number;
  msPerInputToken: number;
  msPerOutputToken: number;
  minCompletionRate: number;
  maxCompletionDropFromBaseline: number;
  maxCrashRate: number;
  maxTimeoutRate: number;
  /** A challenger must be at least this much faster than the leader. */
  takeoverMargin: number;
  /** Relative error of a round's speed-up, measured on testnet. The margin is never below three times this. */
  measurementError: number;
  takeoverPValue: number;
  leaderShare: number;
  previousLeaderShare: number;
  previousLeaderDecayMs: number;
}

export const DEFAULT_PARAMS: ScoringParams = {
  msPerModelCall: 600,
  msPerInputToken: 0.02,
  msPerOutputToken: 12,
  minCompletionRate: 0.8,
  maxCompletionDropFromBaseline: 0.02,
  maxCrashRate: 0.02,
  maxTimeoutRate: 0.05,
  takeoverMargin: 0.025,
  // Standard deviation of an identical entry's score with five attempts per task, simulated from the real-browser timings.
  measurementError: 0.005,
  takeoverPValue: 0.05,
  leaderShare: 0.85,
  previousLeaderShare: 0.15,
  previousLeaderDecayMs: 7 * 24 * 3600 * 1000,
};

/** A failed run costs the full time limit, so unreliability shows up as slowness. */
export function standardTimeMs(run: RunRecord, timeoutMs: number, params: ScoringParams): number {
  if (!run.pass) return timeoutMs;
  const time =
    run.browserMs +
    run.modelCalls * params.msPerModelCall +
    run.inputTokens * params.msPerInputToken +
    run.outputTokens * params.msPerOutputToken;
  return Math.min(time, timeoutMs);
}

export function median(values: number[]): number {
  if (values.length === 0) throw new Error("median of no values");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

export function taskTimeMs(task: TaskResult, params: ScoringParams): number {
  return median(task.runs.map((run) => standardTimeMs(run, task.timeoutMs, params)));
}

export interface Rates {
  completion: number;
  crash: number;
  timeout: number;
}

export function rates(tasks: TaskResult[]): Rates {
  const runs = tasks.flatMap((task) => task.runs);
  if (runs.length === 0) throw new Error("no runs");
  const share = (count: number) => count / runs.length;
  return {
    completion: share(runs.filter((run) => run.pass).length),
    crash: share(runs.filter((run) => run.crashed).length),
    timeout: share(runs.filter((run) => run.timedOut).length),
  };
}

export interface GateResult {
  pass: boolean;
  /** "ok" or the first rule that failed. */
  reason: "ok" | "completion_below_minimum" | "completion_below_baseline" | "too_many_crashes" | "too_many_timeouts";
}

export function gate(candidate: TaskResult[], baseline: TaskResult[], params: ScoringParams): GateResult {
  const own = rates(candidate);
  const reference = rates(baseline);
  if (own.completion < params.minCompletionRate) return { pass: false, reason: "completion_below_minimum" };
  if (own.completion < reference.completion - params.maxCompletionDropFromBaseline) {
    return { pass: false, reason: "completion_below_baseline" };
  }
  if (own.crash > params.maxCrashRate) return { pass: false, reason: "too_many_crashes" };
  if (own.timeout > params.maxTimeoutRate) return { pass: false, reason: "too_many_timeouts" };
  return { pass: true, reason: "ok" };
}

/** Per-task ratio reference time / candidate time, matched by task id. Above 1 means faster. */
/**
 * Speed-up per task: attempt by attempt (both ran the same instance in each attempt), then the
 * median over the attempts. A stall in one run then costs one attempt's ratio, not the task's.
 * Measured on the real browser, an identical entry scored 0.978 by the ratio of the two
 * medians and 0.998 this way: the baseline stalls for about a second in one run in eight.
 */
export function taskSpeedups(candidate: TaskResult[], reference: TaskResult[], params: ScoringParams): number[] {
  const referenceById = new Map(reference.map((task) => [task.taskId, task]));
  return candidate.map((task) => {
    const match = referenceById.get(task.taskId);
    if (!match) throw new Error(`task ${task.taskId} missing from reference results`);
    if (match.runs.length !== task.runs.length || task.runs.length === 0) throw new Error(`task ${task.taskId}: attempts do not line up with the reference`);
    const ratio = median(task.runs.map((run, attempt) =>
      standardTimeMs(match.runs[attempt] as RunRecord, match.timeoutMs, params) / standardTimeMs(run, task.timeoutMs, params)));
    // The median forgives a failed attempt or two. So that being fast at the price of failing now
    // and then cannot pay, a task failed more often than the reference failed it earns no speed-up.
    const failures = (runs: RunRecord[]) => runs.filter((run) => !run.pass).length;
    return failures(task.runs) > failures(match.runs) ? Math.min(ratio, 1) : ratio;
  });
}

/** The average of ratios is the geometric mean. */
export function geometricMean(values: number[]): number {
  if (values.length === 0) throw new Error("mean of no values");
  return Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
}

export function speedup(candidate: TaskResult[], reference: TaskResult[], params: ScoringParams): number {
  return geometricMean(taskSpeedups(candidate, reference, params));
}

function normalCdf(z: number): number {
  // Abramowitz and Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp((-z * z) / 2);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * One-sided Wilcoxon signed-rank test that the ratios are above 1 (normal approximation
 * with continuity correction; meant for 10 or more tasks). Returns the p-value.
 */
export function wilcoxonGreaterThanOne(ratios: number[]): number {
  const differences = ratios.map((ratio) => Math.log(ratio)).filter((value) => value !== 0);
  const n = differences.length;
  if (n === 0) return 1;
  const ranked = differences
    .map((value) => ({ magnitude: Math.abs(value), positive: value > 0, rank: 0 }))
    .sort((a, b) => a.magnitude - b.magnitude);
  for (let start = 0; start < n; ) {
    let end = start;
    while (end + 1 < n && (ranked[end + 1] as (typeof ranked)[number]).magnitude === (ranked[start] as (typeof ranked)[number]).magnitude) end++;
    const rank = (start + end) / 2 + 1;
    for (let index = start; index <= end; index++) (ranked[index] as (typeof ranked)[number]).rank = rank;
    start = end + 1;
  }
  const positiveSum = ranked.filter((item) => item.positive).reduce((sum, item) => sum + item.rank, 0);
  const mean = (n * (n + 1)) / 4;
  const deviation = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24);
  return 1 - normalCdf((positiveSum - mean - 0.5) / deviation);
}

export interface Entry {
  /** Miner identity. */
  uid: number;
  /** Block of the on-chain commitment. Against a title holder the earlier challenger is judged first; with no holder it only separates equal scores. */
  commitBlock: number;
  results: TaskResult[];
}

export interface Leader {
  uid: number;
  commitBlock: number;
  results: TaskResult[];
  /** When it became leader, ms since epoch. */
  since: number;
}

export interface Standing {
  leader: Leader | null;
  previous: { uid: number; dethronedAt: number } | null;
}

export interface Verdict {
  uid: number;
  outcome: "leader" | "gate_failed" | "not_faster_enough" | "not_significant";
  detail: string;
  speedupOverBaseline: number;
}

/**
 * Apply one round. While somebody holds the title, entries are judged in commitment order
 * against whoever holds it at that moment. While nobody does, every entry is judged against
 * the baseline and the fastest one that clears it takes the title; the commitment order only
 * separates entries with exactly the same score.
 */
export function judgeRound(
  standing: Standing,
  entries: Entry[],
  baseline: TaskResult[],
  now: number,
  params: ScoringParams,
): { standing: Standing; verdicts: Verdict[] } {
  let { leader, previous } = standing;
  // The title holder is measured again every round and must still deserve the title: pass the
  // gate and be no slower than the baseline. One that does not leaves without a decaying share.
  if (leader && (!gate(leader.results, baseline, params).pass || speedup(leader.results, baseline, params) < 1)) leader = null;
  const holderAtStart = leader;
  const margin = 1 + Math.max(params.takeoverMargin, 3 * params.measurementError);
  const inOrder = [...entries].sort((a, b) => a.commitBlock - b.commitBlock || a.uid - b.uid);
  // What keeps an entry from taking the title from `holder`, or its gain when nothing does.
  const challenge = (entry: Entry, holder: TaskResult[]): Verdict => {
    const overBaseline = speedup(entry.results, baseline, params);
    const gated = gate(entry.results, baseline, params);
    if (!gated.pass) return { uid: entry.uid, outcome: "gate_failed", detail: gated.reason, speedupOverBaseline: overBaseline };
    const ratios = taskSpeedups(entry.results, holder, params);
    const gain = geometricMean(ratios);
    // Faster than the holder by the margin, and than the baseline too: beating a holder that had a bad round is not enough.
    if (gain < margin || overBaseline < margin)
      return { uid: entry.uid, outcome: "not_faster_enough", detail: Math.min(gain, overBaseline).toFixed(4), speedupOverBaseline: overBaseline };
    const pValue = wilcoxonGreaterThanOne(ratios);
    if (pValue >= params.takeoverPValue)
      return { uid: entry.uid, outcome: "not_significant", detail: pValue.toFixed(4), speedupOverBaseline: overBaseline };
    return { uid: entry.uid, outcome: "leader", detail: gain.toFixed(4), speedupOverBaseline: overBaseline };
  };
  const crown = (entry: Entry): Leader => ({ uid: entry.uid, commitBlock: entry.commitBlock, results: entry.results, since: now });
  let verdicts: Verdict[];
  if (leader) {
    verdicts = [];
    for (const entry of inOrder) {
      const verdict = challenge(entry, leader.results);
      if (verdict.outcome === "leader") leader = crown(entry);
      verdicts.push(verdict);
    }
  } else {
    verdicts = inOrder.map((entry) => challenge(entry, baseline));
    // inOrder is by commitment, and only a strictly higher score replaces the pick: an exact tie stays with the earlier one.
    let fastest: Entry | null = null;
    let fastestScore = 0;
    inOrder.forEach((entry, index) => {
      const verdict = verdicts[index] as Verdict;
      if (verdict.outcome === "leader" && verdict.speedupOverBaseline > fastestScore) [fastest, fastestScore] = [entry, verdict.speedupOverBaseline];
    });
    const winner = fastest as Entry | null;
    if (winner) {
      leader = crown(winner);
      // The title went by score against the baseline, so that is what tells a loser how far behind it was.
      verdicts = verdicts.map((verdict) => verdict.outcome === "leader" && verdict.uid !== winner.uid
        ? { ...verdict, outcome: "not_faster_enough", detail: (verdict.speedupOverBaseline / fastestScore).toFixed(4) }
        : verdict);
    }
  }
  // The decaying share goes to whoever held the title when the round began, however often it changed hands within the round.
  if (holderAtStart && leader && leader.uid !== holderAtStart.uid) previous = { uid: holderAtStart.uid, dethronedAt: now };
  // A miner holding the title has no decaying share left to come back to.
  if (leader && previous?.uid === leader.uid) previous = null;
  return { standing: { leader, previous }, verdicts };
}

/**
 * Miner weights for the chain. With no leader everything goes to the owner uid,
 * which the chain treats as withheld.
 */
export function weights(standing: Standing, ownerUid: number, now: number, params: ScoringParams): Map<number, number> {
  const result = new Map<number, number>();
  if (!standing.leader) {
    result.set(ownerUid, 1);
    return result;
  }
  let previousShare = 0;
  if (standing.previous && standing.previous.uid !== standing.leader.uid) {
    const elapsed = now - standing.previous.dethronedAt;
    const remaining = Math.max(0, 1 - elapsed / params.previousLeaderDecayMs);
    previousShare = params.previousLeaderShare * remaining;
    if (previousShare > 0) result.set(standing.previous.uid, previousShare);
  }
  result.set(standing.leader.uid, 1 - previousShare);
  return result;
}
