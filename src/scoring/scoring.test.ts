import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PARAMS as P,
  gate,
  judgeRound,
  speedup,
  standardTimeMs,
  weights,
  taskSpeedups,
  wilcoxonGreaterThanOne,
} from "./scoring.ts";
import type { RunRecord, Standing, TaskResult } from "./scoring.ts";

const run = (browserMs: number, pass = true, extra: Partial<RunRecord> = {}): RunRecord => ({
  pass,
  browserMs,
  modelCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  crashed: false,
  timedOut: false,
  ...extra,
});

/** `count` tasks, three runs each, around `ms` with a small fixed spread per task. */
const suite = (ms: number, count = 20, failEvery = 0): TaskResult[] =>
  Array.from({ length: count }, (_, index) => ({
    taskId: `t${index}`,
    timeoutMs: 120_000,
    runs: [0, 1, 2].map((attempt) =>
      run(ms * (1 + (index % 5) * 0.01) + attempt * 3, failEvery === 0 || (index * 3 + attempt) % failEvery !== 0),
    ),
  }));

const empty: Standing = { leader: null, previous: null };

test("standard time adds model usage at fixed rates and charges failures the time limit", () => {
  const used = run(1000, true, { modelCalls: 2, inputTokens: 10_000, outputTokens: 100 });
  assert.equal(standardTimeMs(used, 120_000, P), 1000 + 2 * 600 + 10_000 * 0.02 + 100 * 12);
  assert.equal(standardTimeMs(run(50, false), 120_000, P), 120_000);
});

test("speed-up is the ratio to the baseline", () => {
  assert.ok(Math.abs(speedup(suite(5000), suite(10_000), P) - 2) < 0.01);
});

test("gate: below 80% completion, or more than 2 points under the baseline, does not rank", () => {
  assert.equal(gate(suite(1000, 20, 4), suite(1000), P).reason, "completion_below_minimum");
  assert.equal(gate(suite(1000, 20, 20), suite(1000), P).reason, "completion_below_baseline");
  assert.equal(gate(suite(1000), suite(1000), P).reason, "ok");
});

test("gate: crashes above the limit", () => {
  const crashing = suite(1000);
  for (const task of crashing.slice(0, 2)) (task.runs[0] as RunRecord).crashed = true;
  assert.equal(gate(crashing, suite(1000), P).reason, "too_many_crashes");
});

test("wilcoxon: consistent gains are significant, mixed results are not", () => {
  assert.ok(wilcoxonGreaterThanOne(Array.from({ length: 20 }, (_, i) => 1.03 + i * 0.001)) < 0.01);
  assert.ok(wilcoxonGreaterThanOne(Array.from({ length: 20 }, (_, i) => (i % 2 ? 1.2 : 1 / 1.2))) > 0.3);
});

test("a fast but unreliable entry cannot take the title", () => {
  const { standing, verdicts } = judgeRound(empty, [{ uid: 5, commitBlock: 10, results: suite(100, 20, 4) }], suite(1000), 0, P);
  assert.equal(verdicts[0]?.outcome, "gate_failed");
  assert.equal(standing.leader, null);
});

test("first leader must beat the baseline by the margin", () => {
  const baseline = suite(1000);
  const close = judgeRound(empty, [{ uid: 1, commitBlock: 10, results: suite(990) }], baseline, 0, P);
  assert.equal(close.verdicts[0]?.outcome, "not_faster_enough");
  const clear = judgeRound(empty, [{ uid: 1, commitBlock: 10, results: suite(900) }], baseline, 0, P);
  assert.equal(clear.standing.leader?.uid, 1);
});

test("a copy with a tiny tweak does not dethrone a title holder", () => {
  const baseline = suite(1000);
  const held = judgeRound(empty, [{ uid: 3, commitBlock: 100, results: suite(800) }], baseline, 0, P);
  const round = judgeRound(
    held.standing,
    [
      { uid: 9, commitBlock: 200, results: suite(795) },
      { uid: 3, commitBlock: 100, results: suite(800) },
    ],
    baseline,
    1,
    P,
  );
  assert.equal(round.standing.leader?.uid, 3);
  assert.equal(round.verdicts.find((verdict) => verdict.uid === 9)?.outcome, "not_faster_enough");
});

test("with no title holder the fastest entry wins however late it was published, and only an exact tie goes to the earlier one", () => {
  const baseline = suite(1000);
  const round = judgeRound(
    empty,
    [
      { uid: 3, commitBlock: 100, results: suite(800) },
      { uid: 9, commitBlock: 200, results: suite(795) },
      { uid: 4, commitBlock: 300, results: suite(795) },
      { uid: 5, commitBlock: 50, results: suite(995) },
    ],
    baseline,
    0,
    P,
  );
  assert.equal(round.standing.leader?.uid, 9, "judgeRound must not let publishing order decide between unequal scores when nobody holds the title");
  assert.deepEqual(
    round.verdicts.map((verdict) => [verdict.uid, verdict.outcome]),
    [[5, "not_faster_enough"], [3, "not_faster_enough"], [9, "leader"], [4, "not_faster_enough"]],
  );
  assert.ok(round.verdicts.filter((verdict) => verdict.uid === 3 || verdict.uid === 4).every((verdict) => Number(verdict.detail) <= 1), "a loser's detail is its score relative to the winner's, never above 1");
  // Nobody clears the baseline by the margin: no title, whoever is fastest.
  const none = judgeRound(empty, [{ uid: 5, commitBlock: 50, results: suite(995) }, { uid: 6, commitBlock: 60, results: suite(990) }], baseline, 0, P);
  assert.equal(none.standing.leader, null);
});

test("a clear improvement takes over and the previous leader keeps a share that decays to zero", () => {
  const baseline = suite(1000);
  const day = 24 * 3600 * 1000;
  const first = judgeRound(empty, [{ uid: 3, commitBlock: 100, results: suite(800) }], baseline, 0, P);
  const second = judgeRound(first.standing, [{ uid: 7, commitBlock: 300, results: suite(700) }], baseline, day, P);
  assert.equal(second.standing.leader?.uid, 7);
  assert.equal(second.standing.previous?.uid, 3);

  const atTakeover = weights(second.standing, 0, day, P);
  assert.ok(Math.abs((atTakeover.get(7) ?? 0) - 0.85) < 1e-9);
  assert.ok(Math.abs((atTakeover.get(3) ?? 0) - 0.15) < 1e-9);

  const later = weights(second.standing, 0, day + 3.5 * day, P);
  assert.ok(Math.abs((later.get(3) ?? 0) - 0.075) < 1e-9);
  assert.ok(Math.abs((later.get(7) ?? 0) - 0.925) < 1e-9);

  const after = weights(second.standing, 0, day + 8 * day, P);
  assert.equal(after.get(3), undefined);
  assert.equal(after.get(7), 1);
});

test("with no leader the whole miner share goes to the owner uid", () => {
  assert.deepEqual([...weights(empty, 0, 0, P)], [[0, 1]]);
});

test("the takeover margin is never below three times the measurement error", () => {
  const baseline = suite(1000);
  const entry = [{ uid: 1, commitBlock: 10, results: suite(960) }];
  assert.equal(judgeRound(empty, entry, baseline, 0, P).standing.leader?.uid, 1);
  const noisy = judgeRound(empty, entry, baseline, 0, { ...P, measurementError: 0.02 });
  assert.equal(noisy.verdicts[0]?.outcome, "not_faster_enough");
});

test("a title holder that no longer passes the gate, or is slower than the baseline, loses the title without a share", () => {
  const baseline = suite(1000);
  for (const results of [suite(800, 20, 4), suite(1100)]) {
    const standing: Standing = { leader: { uid: 1, commitBlock: 1, since: 0, results }, previous: null };
    assert.deepEqual(judgeRound(standing, [], baseline, 10, P).standing, { leader: null, previous: null });
  }
});

test("beating a title holder that had a bad round is not enough: an entry must also beat the baseline", () => {
  const baseline = suite(1000);
  const standing: Standing = { leader: { uid: 1, commitBlock: 1, since: 0, results: suite(990) }, previous: null };
  const judged = judgeRound(standing, [{ uid: 2, commitBlock: 5, results: suite(995) }, { uid: 3, commitBlock: 6, results: suite(900) }], baseline, 10, P);
  assert.deepEqual(judged.verdicts.map((verdict) => [verdict.uid, verdict.outcome]), [[2, "not_faster_enough"], [3, "leader"]]);
});

test("the decaying share goes to the holder at the start of the round, not to a stepping stone within it", () => {
  const baseline = suite(1000);
  const standing: Standing = { leader: { uid: 1, commitBlock: 1, since: 0, results: suite(900) }, previous: null };
  const judged = judgeRound(standing, [{ uid: 10, commitBlock: 5, results: suite(860) }, { uid: 11, commitBlock: 6, results: suite(800) }], baseline, 10, P);
  assert.equal(judged.standing.leader?.uid, 11);
  assert.deepEqual(judged.standing.previous, { uid: 1, dethronedAt: 10 });
});

test("a miner who regains the title has no old share to fall back on", () => {
  const baseline = suite(1000);
  const standing: Standing = { leader: null, previous: { uid: 1, dethronedAt: 0 } };
  const judged = judgeRound(standing, [{ uid: 1, commitBlock: 5, results: suite(900) }], baseline, 10, P);
  assert.deepEqual([judged.standing.leader?.uid, judged.standing.previous], [1, null]);
});

test("a stall in one run of an identical entry does not move its score", () => {
  const baseline = suite(3000);
  const stalled = baseline.map((task, index) => ({ ...task, runs: task.runs.map((item, attempt) => (attempt === index % 3 ? { ...item, browserMs: item.browserMs + 1000 } : item)) }));
  assert.equal(speedup(stalled, baseline, P), 1);
  assert.equal(speedup(baseline, stalled, P), 1);
});

test("failing a task now and then to be fast on it earns nothing on that task", () => {
  const baseline = suite(3000);
  // Twice as fast everywhere, but one attempt of one task fails: few enough to pass the gate.
  const gambler = suite(1500).map((task, index) => (index === 0 ? { ...task, runs: task.runs.map((item, attempt) => (attempt === 0 ? { ...item, pass: false } : item)) } : task));
  assert.equal(gate(gambler, baseline, P).pass, true);
  const ratios = taskSpeedups(gambler, baseline, P);
  ratios.forEach((ratio, index) => assert.equal(ratio <= 1, index === 0, `task ${index}: ${ratio}`));
  // Where the baseline failed the same attempt, the entry is not blamed for it.
  const flaky = baseline.map((task) => ({ ...task, runs: task.runs.map((item, attempt) => (attempt === 0 ? { ...item, pass: false } : item)) }));
  assert.ok(taskSpeedups(gambler, flaky, P).every((ratio) => ratio > 1.9));
});
