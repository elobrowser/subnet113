import assert from "node:assert/strict";
import { sandboxAvailable } from "../sandbox/box.ts";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runOnce } from "../runner/run.ts";
import { families } from "./index.ts";
import { scriptedAgentFor } from "./solutions.ts";

const sdkPath = fileURLToPath(new URL("../../.work/baseline/package/elo-browser/dist/out/index.js", import.meta.url));
const environment = { browser: "standin" as const };
const skip = !sandboxAvailable() ? "the stand-in browser and its sandbox run on Linux only" : existsSync(sdkPath) ? false : "baseline not built (scripts/build-baseline.sh)";
const seeds = (process.env.SOLUTION_SEEDS ?? "alpha,bravo,charlie").split(",");

// The scripted solution of every family must complete the task with the baseline, on several seeds:
// it is what the screening stage runs, and it proves each task can be done through a browser.
for (const [family, create] of Object.entries(families)) {
  test(`scripted solution completes ${family}`, { skip, timeout: 180_000 }, async () => {
    const site = create();
    await site.start();
    try {
      for (const seed of seeds) {
        const instance = site.prepare(seed);
        let output = "";
        const inner = scriptedAgentFor(site);
        const agent = {
          run: (context: Parameters<typeof inner.run>[0]) =>
            inner.run({
              ...context,
              exec: async (script) => {
                const result = await context.exec(script);
                output = `${result.stdout}\n${result.stderr}`.slice(0, 1500);
                return result;
              },
            }),
        };
        const record = await runOnce(environment, { sdkPath }, instance, agent, () => site.check(instance));
        assert.equal(record.reason, "ok", `${family} seed ${seed}: ${instance.instruction}\n${output}`);
      }
    } finally {
      await site.stop();
    }
  });
}
