import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fingerprint, packDirectory, packFiles } from "../submission/archive.ts";
import { BASELINE_COMMIT, BASELINE_FINGERPRINT, baselineRepoDir } from "./baseline.ts";
import { collect, pushCollection, writeLeader } from "./collection.ts";

test("a round is written into the collection: archive, readable source, result and leader", () => {
  const dir = mkdtempSync(join(tmpdir(), "collection-"));
  const archive = packFiles([
    { path: "submission.json", data: Buffer.from(JSON.stringify({ baselineCommit: "975690a", license: "MIT" })) },
    { path: "skill-body/SKILL.md", data: Buffer.from("# Guide\n") },
    { path: "src/index.ts", data: Buffer.from("export {};\n") },
  ]);
  const mark = fingerprint(archive);
  const leader = { uid: 7, hotkey: "5F", fingerprint: mark, baseline: false };
  collect(dir, { round: 3, firstBlock: 300, seed: "0x1", baselineCommit: "975690a", leader, incumbent: null, submissions: [], rejected: [] }, [archive]);
  assert.deepEqual(readFileSync(join(dir, "archives", `${mark}.tgz`)), archive);
  assert.equal(readFileSync(join(dir, "source", mark, "src/index.ts"), "utf8"), "export {};\n");
  assert.deepEqual(readdirSync(join(dir, "rounds")), ["0003.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "leader.json"), "utf8")), { round: 3, ...leader });
});

test("the leader file is committed in the opening round, before any round file exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "collection-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const remote = mkdtempSync(join(tmpdir(), "collection-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "-q", "--allow-empty", "-m", "Initial commit");
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  writeLeader(dir, 0, { uid: 1, hotkey: "5F", fingerprint: "a".repeat(64), baseline: true });
  pushCollection(dir, 0);
  assert.equal(git("log", "-1", "--format=%s", "origin/main").trim(), "Round 0");
  assert.equal(git("status", "--short"), "");
});

test("BASELINE_FINGERPRINT is the pinned baseline packed as a submission", () => {
  const packed = fingerprint(packDirectory(join(baselineRepoDir, "package/elo-browser"), { baselineCommit: BASELINE_COMMIT, license: "MIT" }));
  assert.equal(packed, BASELINE_FINGERPRINT, "BASELINE_COMMIT changed: set BASELINE_FINGERPRINT in src/validator/baseline.ts to this value and add the archive to the collection");
});
