/**
 * Linux stand-in for the closed-source browser: a plain headless Chromium that the
 * stand-in host (host.ts) drives over the DevTools protocol.
 *
 * It exists only so the evaluation pipeline can be built and tested on Linux until a
 * Linux build of the real browser is available. Timings measured against it say
 * nothing about the real browser.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface StandinSpace {
  id: number;
  name: string;
  browserContextId: string;
  ownership: "agent" | "user";
  activeTargetId?: string;
}

export interface StandinState {
  wsUrl: string;
  pid: number;
  nextSpaceId: number;
  spaces: StandinSpace[];
}

export function readState(file: string): StandinState {
  return JSON.parse(readFileSync(file, "utf8")) as StandinState;
}

export function writeState(file: string, state: StandinState): void {
  writeFileSync(file, JSON.stringify(state, null, 2));
}

export interface StandinBrowser {
  stateFile: string;
  stop(): Promise<void>;
}

/** Start a fresh Chromium (the executable at `executable`) with an empty profile under `workDir`. */
export async function startStandinBrowser(workDir: string, executable: string): Promise<StandinBrowser> {
  const profile = join(workDir, "profile");
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(profile, { recursive: true });
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--window-size=1280,800",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 15_000;
  while (!existsSync(portFile)) {
    if (child.exitCode !== null) throw new Error("stand-in browser exited during start");
    if (Date.now() > deadline) throw new Error("stand-in browser did not start in 15 s");
    await sleep(50);
  }
  let lines: string[] = [];
  while (lines.length < 2) {
    lines = readFileSync(portFile, "utf8").trim().split("\n");
    if (lines.length < 2) await sleep(20);
  }
  const stateFile = join(workDir, "standin.json");
  writeState(stateFile, {
    wsUrl: `ws://127.0.0.1:${lines[0]}${lines[1]}`,
    pid: child.pid ?? 0,
    nextSpaceId: 1,
    spaces: [],
  });
  return {
    stateFile,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(3000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}
