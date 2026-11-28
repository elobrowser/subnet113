import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { commitmentValue, fingerprint, packDirectory, packFiles, parseCommitment, SubmissionError, unpack } from "./archive.ts";
import type { SubmissionFile } from "./archive.ts";
import { buildSubmission, RejectedSubmission } from "./build.ts";
import { checkRedlines } from "./redlines.ts";

const repoDir = fileURLToPath(new URL("../../.work/baseline", import.meta.url));
const packageDir = `${repoDir}/package/elo-browser`;
const outDir = fileURLToPath(new URL("../../.work/test-build", import.meta.url));
const skip = existsSync(`${packageDir}/node_modules`) ? false : "baseline not built (scripts/build-baseline.sh)";
const manifest = { baselineCommit: "975690a", license: "MIT" };
const file = (path: string, text: string): SubmissionFile => ({ path, data: Buffer.from(text) });
const minimal = [file("submission.json", JSON.stringify(manifest)), file("src/index.ts", "export {};\n"), file("skill-body/SKILL.md", "# guide\n")];

test("packing is deterministic and independent of input order", () => {
  assert.equal(fingerprint(packFiles(minimal)), fingerprint(packFiles([...minimal].reverse())));
  assert.deepEqual(unpack(packFiles(minimal)).files.map((item) => item.path), ["skill-body/SKILL.md", "src/index.ts"]);
});

test("paths outside src/ and skill-body/ cannot be packed or unpacked", () => {
  for (const path of ["package.json", "scripts/build.mjs", "src/../package.json", "/etc/passwd", "src//x.ts"]) {
    assert.throws(() => packFiles([...minimal, file(path, "x")]), SubmissionError, path);
  }
});

test("an archive with a symbolic link is rejected", () => {
  const archive = packFiles(minimal);
  const tar = gunzipSync(archive);
  tar.write("2", 156, "latin1");
  assert.throws(() => unpack(gzipSync(tar)), /only plain files/);
});

test("the manifest must name a commit and an allowed licence", () => {
  const withManifest = (value: unknown) => packFiles([file("submission.json", JSON.stringify(value)), ...minimal.slice(1)]);
  assert.throws(() => unpack(withManifest({ baselineCommit: "975690a", license: "Proprietary" })), /license/);
  assert.throws(() => unpack(withManifest({ license: "MIT" })), /baselineCommit/);
});

test("the on-chain value round-trips and other strings are ignored", () => {
  const archive = packFiles(minimal);
  const value = commitmentValue(archive, "https://example.org/a.tgz");
  assert.deepEqual(parseCommitment(value), { fingerprint: fingerprint(archive), url: "https://example.org/a.tgz" });
  assert.equal(parseCommitment("elo1 https://example.org/a.tgz abc"), null);
  assert.equal(parseCommitment(value.replace("https://", "http://")), null);
});

test("red lines: new network or process use is reported, existing use is not", () => {
  const baseline = (path: string) => (path === "src/http.ts" ? 'import http from "node:http";\nawait fetch("x");' : undefined);
  assert.deepEqual(checkRedlines([file("src/http.ts", 'import http from "node:http";\nawait fetch("y");')], baseline), []);
  const found = checkRedlines(
    [file("src/extra.ts", 'import { spawn } from "node:child_process";\nawait fetch("https://x");\nDate.now = () => 0;')],
    baseline,
  );
  assert.deepEqual(found.map((item) => item.rule).sort(), ["clock", "global:fetch", "module:child_process"]);
});

test("the unchanged baseline packs, passes the checks, builds and gives a bundle with its guide", { skip }, async () => {
  const archive = packDirectory(packageDir, manifest);
  const built = await buildSubmission(archive, fingerprint(archive), { repoDir, commit: "975690a" }, outDir);
  assert.ok(existsSync(built.sdkPath));
  assert.match(readFileSync(built.sdkPath.replace(/index\.js$/, "elo-browser/SKILL.md"), "utf8"), /elo-browser/);
});

test("a wrong fingerprint, an old baseline and a red-line breach are each rejected", { skip }, async () => {
  const archive = packDirectory(packageDir, manifest);
  await assert.rejects(buildSubmission(archive, "0".repeat(64), { repoDir, commit: "975690a" }, outDir), /fingerprint/);
  await assert.rejects(buildSubmission(archive, fingerprint(archive), { repoDir, commit: "abc1234" }, outDir), /baseline/);
  const { files } = unpack(archive);
  const bad = packFiles([file("submission.json", JSON.stringify(manifest)), ...files, file("src/leak.ts", 'import "node:net";')]);
  await assert.rejects(buildSubmission(bad, fingerprint(bad), { repoDir, commit: "975690a" }, outDir), RejectedSubmission);
});

test("code goes under src/ only, the guide is Markdown and bounded", () => {
  const manifest = { path: "submission.json", data: Buffer.from(JSON.stringify({ baselineCommit: "975690a", license: "MIT" })) };
  for (const path of ["skill-body/helper.ts", "skill-body/run.mjs", "src/view.tsx", "src/data.json", "src/tool.cjs"]) {
    assert.throws(() => packFiles([manifest, { path, data: Buffer.from("x") }]), SubmissionError, path);
  }
  assert.throws(() => packFiles([manifest, { path: "skill-body/SKILL.md", data: Buffer.alloc(100_001, 97) }]), /skill-body/);
  assert.doesNotThrow(() => unpack(packFiles([manifest, { path: "skill-body/SKILL.md", data: Buffer.alloc(100_000, 97) }, { path: "src/index.ts", data: Buffer.from("x") }])));
});
