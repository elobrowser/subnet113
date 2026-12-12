/**
 * Calls the Python chain bridge (chain/bridge.py). Everything that touches Bittensor goes
 * through it; this file only starts the process and reads its JSON.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChainEntry } from "../validator/intake.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

export interface ChainTarget {
  network: string;
  netuid: number;
}

export interface Signer {
  wallet: string;
  hotkey: string;
  walletPath?: string;
}

export interface ChainInfo {
  block: number;
  tempo: number;
  ownerUid: number;
  /** Uid of the miner that stands for the baseline, or null when it is not registered here. */
  baselineUid: number | null;
  /** 0 during the opening round, counted from the origin block. */
  roundIndex: number;
  roundSeed: string;
  roundStartBlock: number;
}

export interface Standing {
  block: number;
  /** Every submission on chain, in uid order. */
  submissions: { uid: number; hotkey: string; coldkey: string; registeredBlock: number; commitBlock: number; address: string; fingerprint: string; minerShare: number }[];
  /** Who receives the miner share now, largest first. */
  paid: { uid: number; hotkey: string; minerShare: number }[];
}

function python(): string {
  if (process.env.BRIDGE_PYTHON) return process.env.BRIDGE_PYTHON;
  const local = process.platform === "win32" ? `${root}.venv\\Scripts\\python.exe` : `${root}.venv/bin/python`;
  return existsSync(local) ? local : "python3";
}

function call<T>(args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(python(), [`${root}chain/bridge.py`, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        reject(new Error(`chain bridge gave no JSON (exit ${code}): ${stderr.trim().slice(-400)}`));
        return;
      }
      const failure = (parsed as { error?: unknown }).error;
      if (code !== 0 || failure !== undefined) reject(new Error(`chain bridge: ${String(failure ?? `exit ${code}`)}`));
      else resolve(parsed as T);
    });
  });
}

const target = (chain: ChainTarget) => ["--network", chain.network, "--netuid", String(chain.netuid)];
const signer = (who: Signer) => ["--wallet", who.wallet, "--hotkey", who.hotkey, ...(who.walletPath ? ["--wallet-path", who.walletPath] : [])];

/** `roundBlocks`: length of an evaluation round in blocks; the round and its seed are aligned to block height. */
export const chainInfo = (chain: ChainTarget, roundBlocks: number, originBlock: number, baselineHotkey: string) =>
  call<ChainInfo>(["info", ...target(chain), "--round-blocks", String(roundBlocks), "--origin-block", String(originBlock), "--baseline-hotkey", baselineHotkey]);
/** `atBlock`: read the state as of that block, so every validator sees the same list for a round. */
export const chainEntries = (chain: ChainTarget, atBlock?: number) =>
  call<ChainEntry[]>(["entries", ...target(chain), ...(atBlock === undefined ? [] : ["--at-block", String(atBlock)])]);
export const chainStanding = (chain: ChainTarget) => call<Standing>(["standing", ...target(chain)]);
export const publish = (chain: ChainTarget, who: Signer, value: string) =>
  call<Record<string, unknown>>(["publish", ...target(chain), ...signer(who), "--value", value]);
/** The miner's hotkey address and its signature over `message`. Nothing goes to the chain. */
export const signMessage = (who: Signer, message: string) =>
  call<{ hotkey: string; signature: string }>(["sign", ...signer(who), "--message", message]);
export const setWeights = (chain: ChainTarget, who: Signer, weights: Map<number, number>) =>
  call<Record<string, unknown>>(["set-weights", ...target(chain), ...signer(who), "--weights", JSON.stringify(Object.fromEntries(weights))]);
