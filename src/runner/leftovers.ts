/**
 * Does anything a run leaves in the browser reach the next run?
 *
 * Two runs against a small site of our own, through the same path every measured run takes.
 * The first leaves a login cookie, a cached file and a stored value; the second looks for them.
 * A run that can read what an earlier one left can carry answers from one attempt of a task to
 * the next, so the validator refuses to measure with a browser where this finds anything.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TaskInstance } from "../tasks/types.ts";
import { createScriptedAgent } from "./agent.ts";
import { runOnce } from "./run.ts";
import type { Environment, AgentLayer } from "./run.ts";

export type Leftover = "cookie" | "http cache" | "stored value";

export async function leftovers(environment: Environment, layer: AgentLayer): Promise<Leftover[]> {
  const mark = randomBytes(12).toString("hex");
  let assetRequests = 0;
  let cookieSeen = false;
  let stored: string | null = null;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://x");
    response.setHeader("content-type", "text/html");
    response.setHeader("cache-control", "no-store");
    if (url.pathname === "/") response.setHeader("set-cookie", `probe=${mark}; Max-Age=600; Path=/; HttpOnly; SameSite=Strict`);
    if (url.pathname === "/verify") cookieSeen = (request.headers.cookie ?? "").includes(mark);
    if (url.pathname === "/asset") {
      assetRequests++;
      response.setHeader("cache-control", "private, max-age=600");
    }
    if (url.pathname === "/report") stored = url.searchParams.get("stored");
    response.end("<p>probe</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const instance = (id: string): TaskInstance => ({ id, family: "leftovers", seed: mark, instruction: "", startUrl: `${origin}/`, timeoutMs: 60_000 });
  const open = (spaceName: string, url: string) => `const task = await taskSpace(${JSON.stringify(spaceName)});\nconst page = task.page("p1");\nawait page.goto(${JSON.stringify(url)});\n`;
  const fetchAsset = `await page.evaluate(() => fetch("/asset").then((response) => response.text()));\n`;
  try {
    const leave = createScriptedAgent((c) => [open(c.spaceName, `${origin}/`) + fetchAsset + `await page.evaluate(() => localStorage.setItem("probe", "left"));\n`]);
    const look = createScriptedAgent((c) => [
      open(c.spaceName, `${origin}/verify`) + fetchAsset + `await page.evaluate(() => fetch("/report?stored=" + (localStorage.getItem("probe") ?? "")).then((response) => response.text()));\n`,
    ]);
    await runOnce(environment, layer, instance("leftovers:leave"), leave, () => ({ pass: true, reason: "ok" }));
    if (assetRequests !== 1) throw new Error("the leftovers probe did not run: the first run never fetched its file");
    await runOnce(environment, layer, instance("leftovers:look"), look, () => ({ pass: true, reason: "ok" }));
    if (stored === null) throw new Error("the leftovers probe did not run: the second run never reported");
    const found: Leftover[] = [];
    if (cookieSeen) found.push("cookie");
    if (assetRequests === 1) found.push("http cache");
    if (stored === "left") found.push("stored value");
    return found;
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
}
