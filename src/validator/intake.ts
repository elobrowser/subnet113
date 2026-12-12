/**
 * From what miners published on chain to bundles that can be evaluated: parse, keep one miner
 * per coldkey and the earliest publisher of each archive, download, verify, check and build.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { fingerprint, LIMITS, parseCommitment } from "../submission/archive.ts";
import { buildSubmission, RejectedSubmission } from "../submission/build.ts";
import type { Baseline } from "../submission/build.ts";
import { heldId } from "../submission/upload.ts";

export interface ChainEntry {
  uid: number;
  hotkey: string;
  /** The account that owns the miner. */
  coldkey: string;
  /** Block at which the miner took its uid. */
  registeredBlock: number;
  /** Block at which the value was written. */
  commitBlock: number;
  value: string;
}

export interface Candidate {
  uid: number;
  commitBlock: number;
  fingerprint: string;
  sdkPath: string;
}

export interface Rejection {
  uid: number;
  reason: string;
}

export type FetchArchive = (url: string) => Promise<Buffer>;

/** The only host a GitHub token is ever sent to when downloading. */
export const GITHUB_RAW_HOST = "raw.githubusercontent.com";

/**
 * One miner per coldkey is measured: the one that took its uid first, among those of the
 * coldkey that published a submission. A coldkey whose miner holds the lead (`leaderUid`) is
 * represented by that miner, so the lead cannot be held by one miner while another of the same
 * coldkey is measured. The others are named with the uid that stands for them.
 */
export function onePerColdkey(entries: ChainEntry[], leaderUid?: number): { kept: ChainEntry[]; rejections: Rejection[] } {
  const first = new Map<string, ChainEntry>();
  const leads = (entry: ChainEntry) => entry.uid === leaderUid;
  for (const entry of entries) {
    if (!parseCommitment(entry.value)) continue;
    const held = first.get(entry.coldkey);
    if (held && leads(held)) continue;
    if (!held || leads(entry) || entry.registeredBlock < held.registeredBlock || (entry.registeredBlock === held.registeredBlock && entry.uid < held.uid)) first.set(entry.coldkey, entry);
  }
  const kept: ChainEntry[] = [];
  const rejections: Rejection[] = [];
  for (const entry of entries) {
    const held = first.get(entry.coldkey);
    if (!parseCommitment(entry.value) || held === entry) kept.push(entry);
    else {
      const why = leads(held as ChainEntry) ? "which holds the lead" : "which registered first";
      rejections.push({ uid: entry.uid, reason: `same coldkey as uid ${(held as ChainEntry).uid}, ${why}: one miner per coldkey is measured` });
    }
  }
  return { kept, rejections };
}

/**
 * Accept the invitations to repositories that miners shared with the validator's GitHub account.
 * Throws when GitHub cannot be asked right now, so that the caller tries again before reading
 * a shared repository as missing.
 */
export async function acceptGithubInvitations(githubToken: string): Promise<number> {
  const headers = { authorization: `Bearer ${githubToken}`, accept: "application/vnd.github+json", "user-agent": "elo-validator" };
  const ask = (url: string, method = "GET") => fetch(url, { method, headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  // All of them are listed before any is accepted: accepting shortens the list and shifts its pages.
  const ids: number[] = [];
  for (let page = 1; page <= 50; page++) {
    const response = await ask(`https://api.github.com/user/repository_invitations?per_page=100&page=${page}`);
    if (!response.ok) throw new Error(`GitHub answered ${response.status} when listing invitations`);
    const invitations = (await response.json()) as { id: number }[];
    ids.push(...invitations.map((invitation) => invitation.id));
    if (invitations.length < 100) break;
  }
  let accepted = 0;
  for (const id of ids) {
    const answer = await ask(`https://api.github.com/user/repository_invitations/${id}`, "PATCH");
    if (answer.ok) accepted++;
    // An invitation that was withdrawn or expired is passed over; a busy GitHub is not.
    else if (answer.status === 429 || answer.status >= 500) throw new Error(`GitHub answered ${answer.status} when accepting an invitation`);
  }
  return accepted;
}

/** True for loopback, private, link-local, carrier-grade NAT and unspecified addresses. */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7));
  return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

/**
 * The address comes from a miner. Refuse anything that resolves to a non-public address.
 * (The name could resolve differently a moment later; the network policy of the validator
 * machine is the real boundary.)
 */
export async function fetchArchiveOverHttps(url: string, githubToken?: string): Promise<Buffer> {
  const { hostname, protocol } = new URL(url);
  if (protocol !== "https:") throw new Error("only https downloads are allowed");
  const host = hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((item) => item.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error("download address is not public");
  const get = (headers?: Record<string, string>) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000), headers });
  let response = await get();
  // A private GitHub repository answers 404 to a stranger. One shared with the validator's
  // account answers that account; the token goes to GitHub's raw host and nowhere else.
  if (response.status === 404 && githubToken && hostname === GITHUB_RAW_HOST) response = await get({ authorization: `token ${githubToken}` });
  if (!response.ok) throw new Error(`download answered ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > LIMITS.archiveBytes) throw new Error("archive too large");
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    received += chunk.length;
    if (received > LIMITS.archiveBytes) throw new Error("archive too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * `skip` holds fingerprints that need no new evaluation (already judged in an earlier round).
 * One miner per coldkey is taken. An archive published by several miners counts only for the
 * one who published it first.
 */
export async function intake(
  entries: ChainEntry[],
  baseline: Baseline,
  buildRoot: string,
  fetchArchive: FetchArchive,
  skip: ReadonlySet<string> = new Set(),
  leaderUid?: number,
): Promise<{ candidates: Candidate[]; rejections: Rejection[] }> {
  const candidates: Candidate[] = [];
  const { kept, rejections } = onePerColdkey(entries, leaderUid);
  const firstPublisher = new Map<string, number>();
  const ordered = [...kept].sort((a, b) => a.commitBlock - b.commitBlock || a.uid - b.uid);
  for (const entry of ordered) {
    const parsed = parseCommitment(entry.value);
    if (!parsed) {
      rejections.push({ uid: entry.uid, reason: "published value is not a submission" });
      continue;
    }
    // An archive the project's intake keeps is published under a random id, with no fingerprint
    // on chain. The intake stores by fingerprint and took the archive from this very miner, so
    // what it delivers is what was submitted; its fingerprint is taken from the bytes.
    let held: Buffer | undefined;
    let mark = parsed.fingerprint;
    if (heldId(parsed.url) === parsed.fingerprint) {
      try {
        held = await fetchArchive(parsed.url);
        mark = fingerprint(held);
      } catch (error) {
        rejections.push({ uid: entry.uid, reason: `could not be fetched: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
    }
    const earlier = firstPublisher.get(mark);
    if (earlier !== undefined) {
      rejections.push({ uid: entry.uid, reason: `same archive as uid ${earlier}, who published it first` });
      continue;
    }
    if (skip.has(mark)) {
      firstPublisher.set(mark, entry.uid);
      continue;
    }
    try {
      const archive = held ?? (await fetchArchive(parsed.url));
      const built = await buildSubmission(archive, mark, baseline, join(buildRoot, mark));
      // Only an entry that really delivers the archive counts as its first publisher: one that
      // names somebody else's archive and serves nothing must not push the real author out.
      firstPublisher.set(mark, entry.uid);
      candidates.push({ uid: entry.uid, commitBlock: entry.commitBlock, fingerprint: built.fingerprint, sdkPath: built.sdkPath });
    } catch (error) {
      const reason = error instanceof RejectedSubmission ? error.message : `could not be fetched: ${error instanceof Error ? error.message : String(error)}`;
      rejections.push({ uid: entry.uid, reason });
    }
  }
  return { candidates, rejections: rejections.sort((a, b) => a.uid - b.uid) };
}
