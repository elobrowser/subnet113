/**
 * From what miners published on chain to bundles that can be evaluated: parse, keep the
 * earliest publisher of each archive, download, verify, check and build.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { LIMITS, parseCommitment } from "../submission/archive.ts";
import { buildSubmission, RejectedSubmission } from "../submission/build.ts";
import type { Baseline } from "../submission/build.ts";

export interface ChainEntry {
  uid: number;
  hotkey: string;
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
export async function fetchArchiveOverHttps(url: string): Promise<Buffer> {
  const { hostname, protocol } = new URL(url);
  if (protocol !== "https:") throw new Error("only https downloads are allowed");
  const host = hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((item) => item.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error("download address is not public");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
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
 * An archive published by several miners counts only for the one who published it first.
 */
export async function intake(
  entries: ChainEntry[],
  baseline: Baseline,
  buildRoot: string,
  fetchArchive: FetchArchive,
  skip: ReadonlySet<string> = new Set(),
): Promise<{ candidates: Candidate[]; rejections: Rejection[] }> {
  const candidates: Candidate[] = [];
  const rejections: Rejection[] = [];
  const firstPublisher = new Map<string, number>();
  const ordered = [...entries].sort((a, b) => a.commitBlock - b.commitBlock || a.uid - b.uid);
  for (const entry of ordered) {
    const parsed = parseCommitment(entry.value);
    if (!parsed) {
      rejections.push({ uid: entry.uid, reason: "published value is not a submission" });
      continue;
    }
    const earlier = firstPublisher.get(parsed.fingerprint);
    if (earlier !== undefined) {
      rejections.push({ uid: entry.uid, reason: `same archive as uid ${earlier}, who published it first` });
      continue;
    }
    if (skip.has(parsed.fingerprint)) {
      firstPublisher.set(parsed.fingerprint, entry.uid);
      continue;
    }
    try {
      const archive = await fetchArchive(parsed.url);
      const built = await buildSubmission(archive, parsed.fingerprint, baseline, join(buildRoot, parsed.fingerprint));
      // Only an entry that really delivers the archive counts as its first publisher: one that
      // names somebody else's archive and serves nothing must not push the real author out.
      firstPublisher.set(parsed.fingerprint, entry.uid);
      candidates.push({ uid: entry.uid, commitBlock: entry.commitBlock, fingerprint: built.fingerprint, sdkPath: built.sdkPath });
    } catch (error) {
      const reason = error instanceof RejectedSubmission ? error.message : `could not be fetched: ${error instanceof Error ? error.message : String(error)}`;
      rejections.push({ uid: entry.uid, reason });
    }
  }
  return { candidates, rejections };
}
