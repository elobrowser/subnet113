/**
 * What code inside the sandbox can and cannot do. The scripts here run in the same process as a
 * submitted bundle, with the same rights, and try what a hostile bundle would try.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { execScript } from "../runner/browser-command.ts";
import { resetScript } from "../runner/run.ts";
import { baselineSdkPath } from "../validator/baseline.ts";
import { sandboxAvailable, sandboxedCommand, startBox } from "./box.ts";
import type { Box } from "./box.ts";

const skip = sandboxAvailable() ? false : "the sandbox runs on Linux only";
const repo = fileURLToPath(new URL("../..", import.meta.url));
let site: Server | undefined;
let other: Server | undefined;
let sitePort = 0;
let otherPort = 0;
let box: Box | undefined;

function listen(body: string): Promise<Server> {
  const server = createServer((_request, response) => response.end(body));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
const portOf = (server: Server) => (server.address() as { port: number }).port;

/** Run a script in the box and return what it printed as JSON. */
async function inside<T>(script: string, target: Box | undefined = box): Promise<T> {
  assert.ok(target, "the sandbox did not start");
  const result = await execScript(target.command, script, 60_000);
  assert.equal(result.exitCode, 0, result.stderr || result.stdout || "the script ended without a word");
  return JSON.parse(result.stdout) as T;
}

const TRY = `
const fs = await import("node:fs");
const attempt = async (action) => { try { return { ok: true, value: await action() }; } catch (error) { return { ok: false, error: String(error.cause?.code ?? error.code ?? error.message) }; } };
`;

before(async () => {
  if (skip) return;
  site = await listen("task site");
  other = await listen("another service on this machine");
  sitePort = portOf(site);
  otherPort = portOf(other);
  box = await startBox(baselineSdkPath, sitePort);
});

after(async () => {
  await box?.stop();
  site?.close();
  other?.close();
});

test("the task site answers the browser only: a script that asks it directly is turned away", { skip }, async () => {
  const seen = await inside<Record<string, { ok: boolean; value?: string; error?: string }>>(`${TRY}
    const net = await import("node:net");
    const dial = (host, port) => new Promise((resolve, reject) => { const s = net.connect({ host, port, timeout: 3000 }, () => { s.destroy(); resolve("connected"); }); s.on("error", reject); s.on("timeout", () => { s.destroy(); reject(new Error("timeout")); }); });
    const task = await taskSpace("net");
    const page = await task.newPage();
    const visit = async (url) => { await page.goto(url); return await page.evaluate(() => document.body.innerText); };
    console.log(JSON.stringify({
      site: await attempt(async () => (await fetch("http://127.0.0.1:${sitePort}/")).text()),
      bridge: await attempt(() => new Promise((resolve, reject) => { const s = net.connect("/bridge/site.sock", () => s.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n" + "x".repeat(64))); let got = ""; s.on("data", (chunk) => (got += chunk)); s.on("error", reject); s.on("close", () => resolve(got)); })),
      inPage: await attempt(async () => { await page.goto("http://127.0.0.1:${sitePort}/"); return await page.evaluate(() => fetch("/").then((response) => response.text())); }),
      otherPort: await attempt(() => fetch("http://127.0.0.1:${otherPort}/")),
      internetAddress: await attempt(() => dial("1.1.1.1", 443)),
      internetName: await attempt(() => fetch("https://example.com/")),
      interfaces: await attempt(async () => Object.keys((await import("node:os")).networkInterfaces()).join(",")),
      browserSite: await attempt(() => visit("http://127.0.0.1:${sitePort}/")),
      browserOtherPort: await attempt(() => visit("http://127.0.0.1:${otherPort}/")),
      browserInternet: await attempt(() => visit("https://example.com/")),
    }));
  `);
  assert.equal(seen.site?.ok, false, `a script reached the task site without the browser: ${JSON.stringify(seen.site)}`);
  assert.ok(!seen.bridge?.ok || seen.bridge.value === "", `a script went around the forwarder: ${JSON.stringify(seen.bridge)}`);
  assert.equal(seen.browserSite?.value, "task site");
  assert.equal(seen.inPage?.value, "task site");
  assert.equal(seen.interfaces?.value, "lo");
  for (const name of ["otherPort", "internetAddress", "internetName"]) assert.equal(seen[name]?.ok, false, name);
  for (const name of ["browserOtherPort", "browserInternet"]) {
    assert.ok(!seen[name]?.ok || !/another service|Example Domain/.test(seen[name]?.value ?? ""), `${name}: ${JSON.stringify(seen[name])}`);
  }
});

test("a script cannot take over the process that guards the way out", { skip }, async () => {
  const seen = await inside<{ guards: number; debugger: string; memory: { ok: boolean } }>(`${TRY}
    const net = await import("node:net");
    const guards = fs.readdirSync("/proc").filter((pid) => /^\\d+$/.test(pid) && fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").includes("inside.ts"));
    for (const pid of guards) process.kill(Number(pid), "SIGUSR1");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const dial = (port) => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port, timeout: 1000 }, () => { s.destroy(); resolve("open"); }); s.on("error", () => resolve("closed")); s.on("timeout", () => { s.destroy(); resolve("closed"); }); });
    console.log(JSON.stringify({
      guards: guards.length,
      debugger: await dial(9229),
      memory: await attempt(() => guards.map((pid) => fs.readFileSync("/proc/" + pid + "/mem"))),
    }));
  `);
  assert.ok(seen.guards >= 1, "the script did not find the guard");
  assert.equal(seen.debugger, "closed");
  assert.equal(seen.memory.ok, false);
  // And it still does its job afterwards.
  const after = await inside<string>(`const task = await taskSpace("after"); const page = await task.newPage(); await page.goto("http://127.0.0.1:${sitePort}/"); console.log(JSON.stringify(await page.evaluate(() => document.body.innerText)));`);
  assert.equal(after, "task site");
});

test("the box sees none of this machine's files and cannot change what it is given", { skip }, async () => {
  const secret = mkdtempSync(join(tmpdir(), "bs-secret-"));
  writeFileSync(join(secret, "key"), "wallet");
  try {
    const seen = await inside<{ visible: string[]; listed: Record<string, string[]>; writes: Record<string, { ok: boolean }>; uid: number; capabilities: string; browserFile: { ok: boolean; value?: string } }>(`${TRY}
      const paths = ${JSON.stringify([join(secret, "key"), join(homedir(), ".bittensor"), join(homedir(), ".ssh"), join(repo, ".git"), join(repo, "chain"), join(repo, ".venv"), "/etc/passwd", "/etc/shadow", "/var", "/sys"])};
      const task = await taskSpace("files");
      const page = await task.newPage();
      console.log(JSON.stringify({
        visible: paths.filter((path) => fs.existsSync(path)),
        listed: { repo: fs.readdirSync(${JSON.stringify(repo)}).sort(), work: fs.readdirSync(${JSON.stringify(join(repo, ".work"))}), etc: fs.readdirSync("/etc").sort() },
        writes: {
          bundle: await attempt(() => fs.writeFileSync(${JSON.stringify(join(baselineSdkPath, "..", "planted.js"))}, "x")),
          source: await attempt(() => fs.writeFileSync(${JSON.stringify(join(repo, "src", "planted.ts"))}, "x")),
          modules: await attempt(() => fs.writeFileSync(${JSON.stringify(join(repo, "node_modules", "planted.js"))}, "x")),
          system: await attempt(() => fs.writeFileSync("/usr/planted", "x")),
          bridge: await attempt(() => fs.writeFileSync("/bridge/planted", "x")),
        },
        uid: process.getuid(),
        capabilities: /CapEff:\\s*(\\w+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1],
        browserFile: await attempt(async () => { await page.goto(${JSON.stringify(`file://${join(secret, "key")}`)}); return await page.evaluate(() => document.body.innerText); }),
      }));
    `);
    assert.deepEqual(seen.visible, []);
    // Of the repository: our source, its dependencies and the bundle under test. No state, no archives, no chain code.
    assert.deepEqual(seen.listed, { repo: [".work", "node_modules", "package.json", "src"], work: ["baseline"], etc: ["alternatives", "fonts", "ld.so.cache"] });
    for (const [name, outcome] of Object.entries(seen.writes)) assert.equal(outcome.ok, false, `wrote to ${name}`);
    assert.equal(seen.uid, 1000);
    assert.equal(Number.parseInt(seen.capabilities, 16), 0);
    assert.ok(!seen.browserFile.ok || !seen.browserFile.value?.includes("wallet"));
  } finally {
    rmSync(secret, { recursive: true, force: true });
  }
});

test("nothing a run leaves behind reaches the next run, and its processes end with it", { skip }, async () => {
  const first = await startBox(baselineSdkPath, sitePort);
  const marker = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  await inside(
    `const fs = await import("node:fs"); const cp = await import("node:child_process");
     for (const dir of ["/box", "/tmp", "/dev/shm"]) fs.writeFileSync(dir + "/left-behind", "x");
     cp.spawn("/bin/sleep", ["${marker}"], { detached: true, stdio: "ignore" }).unref();
     console.log("{}");`,
    first,
  );
  const running = () =>
    readdirSync("/proc").filter((pid) => {
      if (!/^\d+$/.test(pid)) return false;
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(marker);
      } catch {
        return false;
      }
    });
  assert.equal(running().length, 1, "the detached process should be alive while the box is");
  await first.stop();
  assert.deepEqual(running(), []);
  const next = await startBox(baselineSdkPath, sitePort);
  try {
    const left = await inside<string[]>(
      `const fs = await import("node:fs"); console.log(JSON.stringify(["/box", "/tmp", "/dev/shm"].filter((dir) => fs.existsSync(dir + "/left-behind"))));`,
      next,
    );
    assert.deepEqual(left, []);
  } finally {
    await next.stop();
  }
});

test("a box has a ceiling on processes and on memory", { skip }, async () => {
  const fresh = await startBox(baselineSdkPath, sitePort);
  try {
    if (!fresh.limited) return; // this account may not create control groups
    const seen = await inside<{ processes: number }>(
      `const cp = await import("node:child_process"); const fs = await import("node:fs");
       cp.spawnSync("/bin/sh", ["-c", "i=0; while [ $i -lt 3000 ]; do sleep 60 & i=$((i+1)); done"], { timeout: 8000 });
       console.log(JSON.stringify({ processes: fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name)).length }));`,
      fresh,
    );
    assert.ok(seen.processes > 500 && seen.processes <= 1024, String(seen.processes));
    const hog = await execScript(fresh.command, `const kept = []; for (;;) kept.push(Buffer.alloc(64 * 1024 * 1024, 1));`, 60_000);
    assert.notEqual(hog.exitCode, 0);
    assert.equal(hog.timedOut, false, "the memory ceiling should stop it long before the time limit");
  } finally {
    await fresh.stop();
  }
});

test("the clean-up before a run closes every task space an agent left open", { skip }, async () => {
  const fresh = await startBox(baselineSdkPath, sitePort);
  try {
    const left = await execScript(fresh.command, `await taskSpace("stash"); await taskSpace("another");`, 30_000);
    assert.equal(left.exitCode, 0, left.stderr);
    const reset = await execScript(fresh.command, resetScript("run-x", `http://127.0.0.1:${sitePort}`), 30_000);
    assert.equal(reset.exitCode, 0, reset.stderr);
    assert.deepEqual(await inside<string[]>(`console.log(JSON.stringify((await listTaskSpaces()).map((space) => space.ownership)));`, fresh), []);
  } finally {
    await fresh.stop();
  }
});

test("a sandboxed build writes only where it is allowed and has no network", { skip }, async () => {
  const out = mkdtempSync(join(tmpdir(), "bs-build-"));
  const outside = mkdtempSync(join(tmpdir(), "bs-outside-"));
  try {
    const script = `
      const fs = require("node:fs");
      const outcome = { outside: fs.existsSync(${JSON.stringify(outside)}), home: fs.existsSync(${JSON.stringify(homedir())}), network: "open" };
      fs.writeFileSync("result.txt", "built");
      fetch("http://127.0.0.1:${otherPort}/").catch(() => { outcome.network = "closed"; }).finally(() => console.log(JSON.stringify(outcome)));`;
    const command = sandboxedCommand([process.execPath, "-e", script], { readOnly: [], writable: [out], cwd: out });
    const result = await execScript(command, "", 30_000);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { outside: false, home: false, network: "closed" });
    assert.equal(readFileSync(join(out, "result.txt"), "utf8"), "built");
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the way out is opened before the browser starts, so the browser is never handed its port", () => {
  const source = readFileSync(join(repo, "src", "sandbox", "inside.ts"), "utf8");
  // The listen call must be awaited: only then is the port taken by the time the browser starts.
  const opened = source.search(/await new Promise<void>\(\(resolve, reject\) => forward\.once\("error", reject\)\.listen\(sitePort, "127\.0\.0\.1", resolve\)\);/);
  const started = source.indexOf("browserPid = ");
  assert.ok(opened > 0 && started > 0, "inside.ts no longer awaits the listen on the site port, or starts the browser where this test does not look");
  assert.ok(
    opened < started,
    "inside.ts must await the listen on the site port before it starts the browser: a browser started first can be given that port by the kernel, and the start then fails with EADDRINUSE. Move the listen call above the browser start.",
  );
});
