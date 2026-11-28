import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fingerprint, packFiles } from "../submission/archive.ts";
import { collect } from "./collection.ts";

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
