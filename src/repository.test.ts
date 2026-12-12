import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("everything in the repository is written in English", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const found: string[] = [];
  for (const file of files) {
    const text = readFileSync(`${root}/${file}`, "utf8");
    text.split("\n").forEach((line, index) => {
      // Han, kana, hangul and their punctuation: working notes in another language do not belong here.
      if (/[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(line)) found.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(found, [], "rewrite these lines in English, or keep the file out of the repository");
});

test("documents describe how things work, not what is unfinished", () => {
  const files = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const found: string[] = [];
  for (const file of files) {
    readFileSync(`${root}/${file}`, "utf8").split("\n").forEach((line, index) => {
      if (/not there yet|has not been|have not been|not built|not in place|unverified|outstanding|known and open|limits today|todo|what has been measured|unit tests only/i.test(line)) found.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(found, [], "status notes and test logs belong in private notes: state the rule or the requirement instead");
});
