/**
 * The public collection: after each round, every submission that was measured is copied into a
 * checkout of the collection repository, with the round's result and the current leader.
 *
 *   archives/<fingerprint>.tgz   the archive exactly as it was measured
 *   source/<fingerprint>/        the same archive unpacked, for reading and comparing
 *   rounds/<number>.json         what was measured in a round and how it came out
 *   leader.json                  who leads now
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fingerprint, unpack } from "../submission/archive.ts";
import type { Rejection } from "./intake.ts";

export interface CollectedSubmission {
  uid: number;
  hotkey: string;
  commitBlock: number;
  fingerprint: string;
  outcome: string;
  detail: string;
  speedupOverBaseline: number | null;
}

export interface Leader {
  uid: number;
  hotkey: string;
  /** Absent while the baseline leads and its miner has published nothing. */
  fingerprint?: string;
  /** True while no submission leads and the reward goes to the miner that stands for the baseline. */
  baseline: boolean;
}

export interface RoundRecord {
  round: number;
  firstBlock: number;
  seed: string;
  baselineCommit: string;
  leader: Leader;
  /** The leader the round began with, measured again in it, and whether it still leads. */
  incumbent: { uid: number; fingerprint: string; keptLead: boolean } | null;
  submissions: CollectedSubmission[];
  rejected: Rejection[];
}

const PATHS = ["archives", "source", "rounds", "leader.json"];
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function collect(dir: string, record: RoundRecord, archives: Iterable<Buffer>): void {
  for (const archive of archives) {
    const mark = fingerprint(archive);
    mkdirSync(join(dir, "archives"), { recursive: true });
    writeFileSync(join(dir, "archives", `${mark}.tgz`), archive);
    const source = join(dir, "source", mark);
    rmSync(source, { recursive: true, force: true });
    for (const file of unpack(archive).files) {
      const target = join(source, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.data);
    }
  }
  mkdirSync(join(dir, "rounds"), { recursive: true });
  writeFileSync(join(dir, "rounds", `${String(record.round).padStart(4, "0")}.json`), json(record));
  writeLeader(dir, record.round, record.leader);
}

/** Also called between measurements, when a leader's uid has passed to another miner. */
export function writeLeader(dir: string, round: number, leader: Leader): void {
  writeFileSync(join(dir, "leader.json"), json({ round, ...leader }));
}

/**
 * Commits what `collect` wrote and pushes whatever has not reached the remote yet, so a push
 * that failed is made up for on a later call. Nothing else in the checkout is committed.
 * Dates are written in UTC.
 */
export function pushCollection(dir: string, round: number): void {
  if (!existsSync(join(dir, ".git"))) return;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: { ...process.env, TZ: "UTC" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // Git refuses a path it has never seen, and the opening round writes no rounds/ file.
  const present = PATHS.filter((path) => existsSync(join(dir, path)));
  if (present.length === 0) return;
  git("add", "-A", "--", ...present);
  if (git("diff", "--cached", "--name-only", "--", ...present) !== "") git("commit", "-q", "-m", `Round ${round}`, "--", ...present);
  if (git("rev-list", "--count", "@{upstream}..HEAD").trim() !== "0") git("push", "-q");
}
