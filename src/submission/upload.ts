import { createHash } from "node:crypto";
import { commitmentValue, fingerprint } from "./archive.ts";

/** The project's intake: it keeps an archive and serves it to the validator at an address named after a random id. */
export const INTAKE_UPLOAD_URL = "https://elobrowser.com/submit/upload";
/** The intake takes nothing larger. A bigger archive needs an address of the miner's own. */
export const INTAKE_ARCHIVE_BYTES = 1024 * 1024;

/**
 * The id in the address of an archive the intake keeps, or null for any other address. A line
 * on chain for such an archive carries this id where the fingerprint would be: the fingerprint
 * stays with the intake, so the chain says nothing about the file.
 */
export const heldId = (url: string): string | null => /^https:\/\/elobrowser\.com\/u\/([0-9a-f]{64})\.tgz$/.exec(url)?.[1] ?? null;

/** What the intake answers besides the address: proof that an id stands for one archive, checkable without publishing its fingerprint. */
export const receiptFor = (id: string, archive: Buffer): string => createHash("sha256").update(`elo-held:${id}:${fingerprint(archive)}`).digest("hex");

/**
 * The line to publish for this archive at this address. For an archive the intake keeps, the
 * receipt the intake gave has to match this very archive: otherwise the line would point at
 * some earlier upload and that one would be measured.
 */
export function publishedLine(archive: Buffer, url: string, receipt?: string): string {
  const id = heldId(url);
  const line = commitmentValue(archive, url);
  if (!id) return line;
  if (receipt !== receiptFor(id, archive)) throw new Error("this address was not given for this archive: pass the --receipt that came with it, or upload the archive again");
  return `${line.slice(0, -64)}${id}`;
}

/** What a miner signs with its hotkey so the intake takes the archive: only registered miners may upload. */
export const uploadMessage = (archive: Buffer): string => `elo-upload:${fingerprint(archive)}`;

/** Who uploads: the hotkey's address and its signature over `uploadMessage(archive)`. */
export interface UploadProof {
  hotkey: string;
  signature: string;
}

/**
 * Hand an archive to the intake and return the address to publish and its receipt. The answer
 * is only trusted if it names exactly these bytes.
 */
export async function uploadArchive(archive: Buffer, proof: UploadProof, endpoint = INTAKE_UPLOAD_URL): Promise<{ url: string; receipt: string }> {
  if (archive.length > INTAKE_ARCHIVE_BYTES)
    throw new Error(`the archive is ${archive.length} bytes and the intake takes ${INTAKE_ARCHIVE_BYTES} at most: host it yourself and use --url`);
  const response = await fetch(endpoint, { method: "POST", body: new Uint8Array(archive), headers: { "content-type": "application/gzip", "x-elo-upload": "2", "x-elo-hotkey": proof.hotkey, "x-elo-signature": proof.signature }, redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`the intake answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const stored = (await response.json()) as { fingerprint?: unknown; url?: unknown; receipt?: unknown };
  if (stored.fingerprint !== fingerprint(archive) || typeof stored.url !== "string" || typeof stored.receipt !== "string")
    throw new Error("the intake stored something other than this archive; nothing was published");
  return { url: stored.url, receipt: stored.receipt };
}
