/**
 * The test suite must pass where there is no sandbox (macOS, Windows): tests that need it skip,
 * and their set-up and clean-up hooks must cope with never having started anything.
 * Runs the Linux-only test files with the platform reported as macOS.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const LINUX_ONLY = ["src/sandbox/box.test.ts", "src/runner/run.test.ts", "src/runner/leftovers.test.ts", "src/tasks/solutions.test.ts", "src/validator/round.test.ts"];

test("the Linux-only tests skip cleanly on another system", { skip: process.platform !== "linux" && "already running on another system" }, () => {
  const pretend = `data:text/javascript,Object.defineProperty(process, "platform", { value: "darwin" });`;
  // Without NODE_TEST_CONTEXT, which would make the inner run report to this one instead of running on its own.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--import", pretend, "--test", ...LINUX_ONLY], { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", env });
  assert.equal(result.status, 0, `fix the hook or test that fails without the sandbox:\n${result.stdout.slice(-3000)}`);
  assert.match(result.stdout, /skipped [1-9]/);
});
