/**
 * Turn a submission archive into a runnable bundle.
 *
 * The validator builds it: the miner's `src/` and `skill-body/` are placed on a clean copy of
 * the baseline package and built with the baseline's own build script, dependencies and
 * lockfile. A miner therefore cannot change dependencies or the build. On Linux the build
 * runs in the sandbox (src/sandbox): no network, and nothing writable but the output directory.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execScript } from "../runner/browser-command.ts";
import { sandboxAvailable, sandboxedCommand } from "../sandbox/box.ts";
import { fingerprint, SubmissionError, unpack } from "./archive.ts";
import { checkRedlines } from "./redlines.ts";
import type { Violation } from "./redlines.ts";

export interface Baseline {
  /** Checkout of the baseline repository (contains package/elo-browser with node_modules installed). */
  repoDir: string;
  /** Commit the checkout is at. */
  commit: string;
}

export interface BuiltSubmission {
  fingerprint: string;
  sdkPath: string;
}

export class RejectedSubmission extends Error {
  readonly violations: Violation[];
  constructor(message: string, violations: Violation[] = []) {
    super(message);
    this.violations = violations;
  }
}

const PACKAGE = "package/elo-browser";

export async function buildSubmission(
  archive: Buffer,
  expectedFingerprint: string,
  baseline: Baseline,
  outDir: string,
): Promise<BuiltSubmission> {
  const actual = fingerprint(archive);
  if (actual !== expectedFingerprint) throw new RejectedSubmission("archive does not match the published fingerprint");
  let unpacked;
  try {
    unpacked = unpack(archive);
  } catch (error) {
    if (error instanceof SubmissionError) throw new RejectedSubmission(error.message);
    throw error;
  }
  if (!baseline.commit.startsWith(unpacked.manifest.baselineCommit) && !unpacked.manifest.baselineCommit.startsWith(baseline.commit)) {
    throw new RejectedSubmission(`built against baseline ${unpacked.manifest.baselineCommit}, current baseline is ${baseline.commit}`);
  }
  const baselinePackage = join(baseline.repoDir, PACKAGE);
  const violations = checkRedlines(unpacked.files, (path) => {
    const file = join(baselinePackage, path);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  });
  if (violations.length > 0) {
    throw new RejectedSubmission(`uses capabilities the baseline does not: ${violations.map((v) => `${v.path} ${v.rule}`).join(", ")}`, violations);
  }

  rmSync(outDir, { recursive: true, force: true });
  const packageDir = join(outDir, PACKAGE);
  mkdirSync(packageDir, { recursive: true });
  for (const name of ["package.json", "package-lock.json", "tsconfig.json", "scripts"]) {
    cpSync(join(baselinePackage, name), join(packageDir, name), { recursive: true });
  }
  symlinkSync(join(baselinePackage, "node_modules"), join(packageDir, "node_modules"), "junction");
  // The build copies the entry Skill from the repository root; it stays the baseline's.
  cpSync(join(baseline.repoDir, "skills"), join(outDir, "skills"), { recursive: true });
  for (const file of unpacked.files) {
    const target = join(packageDir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.data);
  }
  const argv = [realpathSync(process.execPath), "scripts/build.mjs"];
  const command = sandboxAvailable()
    ? sandboxedCommand(argv, { readOnly: [realpathSync(join(baselinePackage, "node_modules"))], writable: [realpathSync(outDir)], cwd: realpathSync(packageDir) })
    : { argv, env: {}, cwd: packageDir };
  const build = await execScript({ ...command, env: { ...command.env, CI: "true" } }, "", 180_000);
  const sdkPath = join(packageDir, "dist", "out", "index.js");
  if (build.timedOut || build.exitCode !== 0 || !existsSync(sdkPath)) {
    throw new RejectedSubmission(`does not build: ${(build.stderr || build.stdout).trim().slice(-600)}`);
  }
  return { fingerprint: actual, sdkPath };
}
