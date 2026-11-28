/**
 * Run tasks against an agent layer and produce the records the scoring rules consume.
 * Every run gets a new task space; on Linux, also a new sandbox with a new browser and an empty
 * profile (src/sandbox): the stand-in, or the real browser when its folder is given.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunRecord, TaskResult } from "../scoring/scoring.ts";
import { startBox } from "../sandbox/box.ts";
import type { GateState, TaskInstance, TaskSite } from "../tasks/types.ts";
import type { Agent } from "./agent.ts";
import { execScript, realBrowserCommand } from "./browser-command.ts";
import type { BrowserCommand, ExecResult } from "./browser-command.ts";

export interface AgentLayer {
  /** Absolute path of the built bundle (dist/out/index.js of the agent layer package). */
  sdkPath: string;
}

export interface Environment {
  /** "standin" runs on Linux without the real browser; "real" needs the browser app installed. */
  browser: "standin" | "real";
  /** A bundle we trust (the baseline), used for housekeeping on the real browser instead of the entry's own code. */
  trustedSdkPath?: string;
  /** Folder of the browser app's Linux build. With it every run gets a new sandbox with a new copy of the real browser. */
  appDir?: string;
}

/** The guide an agent layer ships for agents, next to its bundle. */
export function readGuide(layer: AgentLayer): string {
  return readFileSync(join(dirname(layer.sdkPath), "elo-browser", "SKILL.md"), "utf8");
}

class RunTimeout extends Error {}

/** Closes the run's task space and its tabs. */
export function closeSpaceScript(spaceName: string): string {
  return `const task = await taskSpace(${JSON.stringify(spaceName)});\nawait task.finish({ keep: [] });\n`;
}

/**
 * The real browser keeps one profile and its task spaces across runs. Before a run, with code we
 * trust: close every task space an agent left open (an entry could park pages there), then drop
 * what earlier runs stored for the task site under either of its names, and the HTTP cache.
 * Spaces the user owns are left alone; a validator's browser is not for other agent work.
 */
export function resetScript(spaceName: string, origin: string): string {
  const url = new URL(origin);
  const origins = [...new Set([origin, `${url.protocol}//localhost:${url.port}`, `${url.protocol}//127.0.0.1:${url.port}`])];
  return [
    `for (const space of await listTaskSpaces()) {`,
    `  if (space.ownership === "agent") await (await taskSpace(space.id)).finish({ keep: [] });`,
    `  else if (space.ownership === "agentDelegatedToUser") await (await takeOverTaskSpace(space.id)).finish({ keep: [] });`,
    `}`,
    `const task = await taskSpace(${JSON.stringify(`${spaceName}-reset`)});`,
    `const page = task.page("p1");`,
    `await page.cdp("Network.clearBrowserCache");`,
    `for (const origin of ${JSON.stringify(origins)}) await page.cdp("Storage.clearDataForOrigin", { origin, storageTypes: "all" });`,
    `await task.finish({ keep: [] });`,
    "",
  ].join("\n");
}

export async function runOnce(
  environment: Environment,
  layer: AgentLayer,
  instance: TaskInstance,
  agent: Agent,
  check: () => { pass: boolean; reason: string },
  gate: (state: GateState) => void = () => {},
): Promise<RunRecord & { reason: string }> {
  // Until the browser is clean, pages an earlier run left open get no answer from the new attempt.
  gate("refuse");
  const sitePort = Number(new URL(instance.startUrl).port);
  const box = environment.browser === "standin" ? await startBox(layer.sdkPath, sitePort) : environment.appDir ? await startBox(layer.sdkPath, sitePort, environment.appDir) : null;
  const command: BrowserCommand = box ? box.command : realBrowserCommand(layer.sdkPath);
  const spaceName = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (!box) {
    const reset = await execScript(realBrowserCommand(environment.trustedSdkPath ?? layer.sdkPath), resetScript(spaceName, new URL(instance.startUrl).origin), 30_000);
    if (reset.exitCode !== 0) throw new Error(`cannot clear the browser before a run: ${(reset.stderr || reset.stdout).trim().slice(-600)}`);
  }
  gate("hold");
  const deadline = performance.now() + instance.timeoutMs;
  let browserMs = 0;
  let crashed = false;
  let timedOut = false;
  let usage = { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
  let verdict = { pass: false, reason: "not_run" };
  const abort = new AbortController();
  const limit = setTimeout(() => abort.abort(new RunTimeout()), instance.timeoutMs);
  const expired = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new RunTimeout()), { once: true }));
  try {
    const running = agent.run({
      instruction: instance.instruction,
      startUrl: instance.startUrl,
      guide: () => readGuide(layer),
      signal: abort.signal,
      spaceName,
      async exec(script): Promise<ExecResult> {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new RunTimeout();
        // The task site answers only while a script runs: time between scripts (waiting for the model) is not counted, so nothing may happen in it.
        gate("open");
        let result: ExecResult;
        try {
          result = await execScript(command, script, remaining);
        } finally {
          gate("hold");
        }
        browserMs += result.ms;
        if (result.timedOut) throw new RunTimeout();
        // Exit code 1 is an error in the agent's script; anything else is the agent layer or host failing.
        if (result.exitCode !== 0 && result.exitCode !== 1) crashed = true;
        return result;
      },
    });
    running.catch(() => {});
    usage = await Promise.race([running, expired]);
  } catch (error) {
    if (error instanceof RunTimeout || abort.signal.aborted) timedOut = true;
    else throw error;
  } finally {
    clearTimeout(limit);
    // Decided before any housekeeping, so nothing done after the measured time can count.
    verdict = timedOut ? { pass: false, reason: "timeout" } : check();
    // The real browser keeps running between runs: close what this run opened, with code we trust.
    if (!box) await execScript(realBrowserCommand(environment.trustedSdkPath ?? layer.sdkPath), closeSpaceScript(spaceName), 20_000);
    await box?.stop();
  }
  return { pass: verdict.pass, reason: verdict.reason, browserMs, ...usage, crashed, timedOut };
}

export interface PlannedTask {
  site: TaskSite;
  seed: string;
  agent: Agent;
}

export function attemptSeed(seed: string, attempt: number): string {
  return attempt === 0 ? seed : `${seed}-${attempt}`;
}

export interface LabelledLayer extends AgentLayer {
  label: string;
}

/**
 * Run each task `repeats` times with every agent layer and group the records per agent layer and task.
 *
 * The agent layers take turns within each attempt of each task, and who goes first rotates. A
 * machine or a browser that drifts during a round (warming up, slowing down) then touches all
 * of them alike, instead of favouring whichever was measured first.
 */
export async function runSuites(
  environment: Environment,
  layers: LabelledLayer[],
  tasks: PlannedTask[],
  repeats: number,
  onRun?: (label: string, taskId: string, attempt: number, record: RunRecord & { reason: string }) => void,
): Promise<TaskResult[][]> {
  const results: TaskResult[][] = layers.map(() => []);
  for (const [taskIndex, task] of tasks.entries()) {
    const runs: RunRecord[][] = layers.map(() => []);
    // Each attempt is a different instance of the task (the same one for every agent layer), so
    // nothing learned in one attempt answers the next. The task is named after its first.
    const taskId = task.site.prepare(attemptSeed(task.seed, 0)).id;
    let instance = task.site.prepare(attemptSeed(task.seed, 0));
    for (let attempt = 0; attempt < repeats; attempt++) {
      for (let turn = 0; turn < layers.length; turn++) {
        const which = (taskIndex + attempt + turn) % layers.length;
        const layer = layers[which] as LabelledLayer;
        instance = task.site.prepare(attemptSeed(task.seed, attempt));
        const current = instance;
        const record = await runOnce(environment, layer, current, task.agent, () => task.site.check(current), (state) => task.site.gate?.(state));
        onRun?.(layer.label, taskId, attempt, record);
        const { reason: _reason, ...run } = record;
        (runs[which] as RunRecord[]).push(run);
      }
    }
    for (const [which, list] of runs.entries()) (results[which] as TaskResult[]).push({ taskId, timeoutMs: instance.timeoutMs, runs: list });
  }
  return results;
}
