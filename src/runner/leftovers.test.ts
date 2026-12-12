import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { sandboxAvailable } from "../sandbox/box.ts";
import { baselineSdkPath } from "../validator/baseline.ts";
import { leftovers } from "./leftovers.ts";

const skip = !sandboxAvailable() ? "the stand-in browser and its sandbox run on Linux only" : existsSync(baselineSdkPath) ? false : "baseline not built (scripts/build-baseline.sh)";

test("a run finds nothing an earlier run left in the browser", { skip }, async () => {
  assert.deepEqual(await leftovers({ browser: "standin" }, { sdkPath: baselineSdkPath }), []);
});
