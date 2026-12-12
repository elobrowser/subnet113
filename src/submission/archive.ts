/**
 * The submission archive: a gzip-compressed tar holding the two directories a miner may
 * change (`src/` and `skill-body/` of the agent layer package) and `submission.json`.
 *
 * Packing is deterministic, so the same files always give the same fingerprint. Reading
 * is strict: anything that is not a plain file at an allowed path is rejected.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/** `guideBytes`: all of skill-body/ together; it goes to the model whole (the baseline guide is about 25 kB). */
export const LIMITS = { files: 2000, fileBytes: 2_000_000, totalBytes: 20_000_000, archiveBytes: 8_000_000, guideBytes: 100_000 };
export const ALLOWED_LICENSES = ["MIT", "Apache-2.0"];
// Code only under src/ (the red-line check reads every file there); skill-body/ holds the guide, as Markdown.
const ALLOWED_PATH = /^(?:submission\.json|src\/[A-Za-z0-9._\-/]+\.(?:ts|mts|mjs)|skill-body\/[A-Za-z0-9._\-/]+\.md)$/;

export interface Manifest {
  /** Commit of the baseline this submission was built against. */
  baselineCommit: string;
  license: string;
}

export interface SubmissionFile {
  path: string;
  data: Buffer;
}

export class SubmissionError extends Error {}

export function fingerprint(archive: Buffer): string {
  return createHash("sha256").update(archive).digest("hex");
}

function checkGuideSize(files: SubmissionFile[]): void {
  const guide = files.filter((file) => file.path.startsWith("skill-body/")).reduce((sum, file) => sum + file.data.length, 0);
  if (guide > LIMITS.guideBytes) throw new SubmissionError(`skill-body/ is ${guide} bytes; the limit is ${LIMITS.guideBytes}`);
}

function checkPath(path: string): void {
  if (!ALLOWED_PATH.test(path) || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new SubmissionError(`path not allowed in a submission: ${path}`);
  }
  if (Buffer.byteLength(path) > 100) throw new SubmissionError(`path longer than 100 bytes: ${path}`);
}

function header(path: string, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(path, 0, "utf8");
  block.write("0000644\0", 100, "latin1");
  block.write("0000000\0", 108, "latin1");
  block.write("0000000\0", 116, "latin1");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  block.write("00000000000\0", 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write("0", 156, "latin1");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

export function packFiles(files: SubmissionFile[]): Buffer {
  const parts: Buffer[] = [];
  checkGuideSize(files);
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    checkPath(file.path);
    parts.push(header(file.path, file.data.length), file.data, Buffer.alloc((512 - (file.data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const archive = gzipSync(Buffer.concat(parts), { level: 9 });
  // Bytes 4-7 are the timestamp and byte 9 the operating system: fixed, so every platform packs the same bytes.
  archive.fill(0, 4, 8);
  archive[9] = 255;
  return archive;
}

function listFiles(root: string, relative: string, out: SubmissionFile[]): void {
  for (const name of readdirSync(join(root, relative)).sort()) {
    const path = `${relative}/${name}`;
    const stat = statSync(join(root, path));
    if (stat.isDirectory()) listFiles(root, path, out);
    else if (stat.isFile()) out.push({ path, data: readFileSync(join(root, path)) });
  }
}

/** Pack `src/` and `skill-body/` of an agent layer package directory. */
export function packDirectory(packageDir: string, manifest: Manifest): Buffer {
  const files: SubmissionFile[] = [{ path: "submission.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) }];
  listFiles(packageDir, "src", files);
  listFiles(packageDir, "skill-body", files);
  return packFiles(files);
}

export function unpack(archive: Buffer): { manifest: Manifest; files: SubmissionFile[] } {
  if (archive.length > LIMITS.archiveBytes) throw new SubmissionError("archive too large");
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: LIMITS.totalBytes + 512 * (LIMITS.files * 2 + 2) });
  } catch {
    throw new SubmissionError("archive is not valid gzip or is too large when unpacked");
  }
  const files: SubmissionFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const type = String.fromCharCode(block[156] ?? 0);
    if (type !== "0" && type !== "\0") throw new SubmissionError("only plain files are allowed in a submission");
    if (block.subarray(345, 500).some((byte) => byte !== 0)) throw new SubmissionError("long path names are not allowed");
    const end = block.indexOf(0);
    const path = block.subarray(0, end < 0 || end > 100 ? 100 : end).toString("utf8");
    checkPath(path);
    if (seen.has(path)) throw new SubmissionError(`duplicate path: ${path}`);
    seen.add(path);
    const size = Number.parseInt(block.subarray(124, 135).toString("latin1"), 8);
    if (!Number.isInteger(size) || size < 0 || size > LIMITS.fileBytes) throw new SubmissionError(`file too large: ${path}`);
    total += size;
    if (files.length + 1 > LIMITS.files || total > LIMITS.totalBytes) throw new SubmissionError("submission too large");
    if (offset + 512 + size > tar.length) throw new SubmissionError("archive is cut short");
    files.push({ path, data: Buffer.from(tar.subarray(offset + 512, offset + 512 + size)) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  checkGuideSize(files);
  const manifestFile = files.find((file) => file.path === "submission.json");
  if (!manifestFile) throw new SubmissionError("submission.json is missing");
  let manifest: Manifest;
  try {
    manifest = JSON.parse(manifestFile.data.toString("utf8")) as Manifest;
  } catch {
    throw new SubmissionError("submission.json is not valid JSON");
  }
  if (typeof manifest.baselineCommit !== "string" || !/^[0-9a-f]{7,40}$/.test(manifest.baselineCommit)) {
    throw new SubmissionError("submission.json: baselineCommit must be a commit id");
  }
  if (!ALLOWED_LICENSES.includes(manifest.license)) {
    throw new SubmissionError(`submission.json: license must be one of ${ALLOWED_LICENSES.join(", ")}`);
  }
  if (!files.some((file) => file.path === "src/index.ts")) throw new SubmissionError("src/index.ts is missing");
  if (!files.some((file) => file.path === "skill-body/SKILL.md")) throw new SubmissionError("skill-body/SKILL.md is missing");
  return { manifest, files: files.filter((file) => file.path !== "submission.json") };
}

/** The line a miner publishes on chain: `elo1 <https address of the archive> <its fingerprint>`. */
export function commitmentValue(archive: Buffer, url: string): string {
  return `elo1 ${url} ${fingerprint(archive)}`;
}

export function parseCommitment(value: string): { fingerprint: string; url: string } | null {
  const match = /^elo1 (https:\/\/\S+) ([0-9a-f]{64})$/.exec(value);
  return match ? { fingerprint: match[2] as string, url: match[1] as string } : null;
}
