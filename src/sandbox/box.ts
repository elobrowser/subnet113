/**
 * The sandbox submitted code runs in on Linux (bubblewrap).
 *
 * A box holds one run: a browser started for it (the browser app when its folder is given, the
 * stand-in otherwise) and every script executed with the entry's bundle.
 * Inside it there is
 *  - no network except one loopback port that leads to the task site of this run, and that port
 *    answers the browser only: a script that connects to it itself is turned away (inside.ts),
 *  - no file of the machine except the system libraries, Node, Chromium, our own source and
 *    the bundle under test, all read-only; no home directory, no wallet, no evaluator state,
 *  - a scratch directory in memory that is gone when the box stops,
 *  - an unprivileged user without capabilities, in its own process namespace: stopping the
 *    box stops everything started in it.
 * Timing and the verdict stay outside. A box is also a control group with a ceiling on memory
 * and on the number of processes. That needs write access to /sys/fs/cgroup (a validator run as
 * root); without it the box runs unlimited and `limited` says so.
 *
 * It needs `bwrap` and `nsenter`, and permission to create user namespaces.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { BrowserCommand } from "../runner/browser-command.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const NODE = realpathSync(process.execPath);
const BOX_DIR = "/box";
const BRIDGE_DIR = "/bridge";
const SCRATCH_BYTES = String(1024 * 1024 * 1024);
const INSIDE_ENV = { HOME: BOX_DIR, TMPDIR: "/tmp", PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };

const CGROUP_ROOT = "/sys/fs/cgroup";
const MAX_PROCESSES = "1024";
const MAX_MEMORY_BYTES = String(4 * 1024 * 1024 * 1024);

/** A control group for one box, or null where this account may not create one. */
function createLimits(): string | null {
  const group = join(CGROUP_ROOT, `browser-subnet-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(group);
  } catch {
    return null;
  }
  writeFileSync(join(group, "pids.max"), MAX_PROCESSES);
  writeFileSync(join(group, "memory.max"), MAX_MEMORY_BYTES);
  writeFileSync(join(group, "memory.swap.max"), "0");
  return group;
}

/** Start `argv` as a member of the group: the shell joins first, then becomes the command. */
function inGroup(group: string | null, argv: string[]): string[] {
  return group ? ["/bin/sh", "-c", 'echo $$ > "$0"/cgroup.procs && exec "$@"', group, ...argv] : argv;
}

async function removeLimits(group: string | null): Promise<void> {
  if (!group) return;
  writeFileSync(join(group, "cgroup.kill"), "1");
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      rmdirSync(group);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

export function sandboxAvailable(): boolean {
  return process.platform === "linux";
}

function isolation(readOnly: string[]): string[] {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--uid", "1000",
    "--gid", "1000",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--hostname", "box",
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/sbin", "/sbin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc",
    "--dev", "/dev",
    "--size", SCRATCH_BYTES, "--tmpfs", "/tmp",
  ];
  const system = ["/etc/fonts", "/etc/ld.so.cache", "/etc/alternatives"].filter((path) => existsSync(path));
  // Only the Node executable itself: the directory it sits in can be anything, a home directory included.
  for (const path of [...system, NODE, ...readOnly]) args.push("--ro-bind", path, path);
  for (const [name, value] of Object.entries(INSIDE_ENV)) args.push("--setenv", name, value);
  return args;
}

/**
 * Wrap a one-shot command: it sees `readOnly` and may write only under `writable`.
 * Used for building a submission.
 */
export function sandboxedCommand(argv: string[], options: { readOnly: string[]; writable: string[]; cwd: string }): BrowserCommand {
  const args = isolation(options.readOnly);
  for (const path of options.writable) args.push("--bind", path, path);
  return { argv: ["bwrap", ...args, "--chdir", options.cwd, "--", ...argv], env: {} };
}

/**
 * Scripts and the browser run as the same user in a box. What keeps a script out of the browser's
 * and the forwarder's memory is the kernel rule that a process may only trace its own descendants.
 */
function requireTraceRestriction(): void {
  let scope = "";
  try {
    scope = readFileSync("/proc/sys/kernel/yama/ptrace_scope", "utf8").trim();
  } catch {
    // no such setting on this kernel
  }
  if (!/^[123]$/.test(scope)) {
    throw new Error("the sandbox needs kernel.yama.ptrace_scope set to 1 or higher (sysctl -w kernel.yama.ptrace_scope=1): without it submitted code could reach into the browser's process");
  }
}

/** Where the browser app keeps the command that runs a script (a folder made by its Linux build). */
export function appCommand(appDir: string): string[] {
  return [join(appDir, "elo"), join(appDir, "resources", "app", "src", "cli", "host.js")];
}

export interface Box {
  /** Runs a script from stdin with the bundle loaded, inside the box. */
  command: BrowserCommand;
  /** Whether memory and the number of processes are capped. */
  limited: boolean;
  stop(): Promise<void>;
}

/**
 * Start a box with a fresh browser: the browser app in `appDir`, or the stand-in when none is given.
 * `sitePort` is the only thing outside it that it can reach.
 */
export async function startBox(sdkPath: string, sitePort: number, appDir?: string): Promise<Box> {
  requireTraceRestriction();
  const bridge = mkdtempSync(join(tmpdir(), "bsb-"));
  const socketPath = join(bridge, "site.sock");
  const sockets = new Set<Socket>();
  // The way out is a socket file every process in the box can see. Only our forwarder knows the
  // pass that opens it (handed over on its standard input), so a script cannot go around the forwarder.
  const pass = randomBytes(32);
  const relay = createServer((inbound) => {
    sockets.add(inbound);
    inbound.once("close", () => sockets.delete(inbound));
    inbound.on("error", () => inbound.destroy());
    let seen = Buffer.alloc(0);
    const admit = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      if (seen.length < pass.length) return;
      inbound.off("data", admit);
      if (!seen.subarray(0, pass.length).equals(pass)) return void inbound.destroy();
      const outbound = connect(sitePort, "127.0.0.1");
      sockets.add(outbound);
      outbound.once("close", () => sockets.delete(outbound));
      inbound.on("error", () => outbound.destroy());
      outbound.on("error", () => inbound.destroy());
      outbound.write(seen.subarray(pass.length));
      inbound.pipe(outbound).pipe(inbound);
    };
    inbound.on("data", admit);
  });
  await new Promise<void>((resolve, reject) => relay.once("error", reject).listen(socketPath, resolve));

  const bundleDir = dirname(sdkPath);
  const browser = appDir ?? chromium.executablePath();
  const args = [
    ...isolation([join(REPO, "src"), join(REPO, "node_modules"), join(REPO, "package.json"), appDir ?? dirname(dirname(browser)), bundleDir]),
    "--size", SCRATCH_BYTES, "--tmpfs", BOX_DIR,
    "--ro-bind", bridge, BRIDGE_DIR,
    "--chdir", BOX_DIR,
    "--json-status-fd", "3",
    "--",
    // Scripts run as the same user and may send signals: the one that opens Node's debugger must do nothing here.
    NODE, "--disable-sigusr1", join(REPO, "src", "sandbox", "inside.ts"), String(sitePort), join(BRIDGE_DIR, "site.sock"), BOX_DIR, appDir ? "app" : "standin", browser,
  ];
  const group = createLimits();
  const [file, ...rest] = inGroup(group, ["bwrap", ...args]);
  const child = spawn(file as string, rest, { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => {});
  child.stdin!.end(pass);
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
    await removeLimits(group);
    const closed = new Promise<void>((resolve) => relay.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
    rmSync(bridge, { recursive: true, force: true });
  };

  let status = "";
  let stdout = "";
  let stderr = "";
  const childPid = () => /"child-pid":\s*(\d+)/.exec(status)?.[1];
  // Ready once both have arrived, on separate streams: the browser is up, and bubblewrap has named the sandbox's process.
  const ready = new Promise<string>((resolve, reject) => {
    const check = () => {
      const pid = childPid();
      if (pid && stdout.includes("ready\n")) resolve(pid);
    };
    (child.stdio[3] as NodeJS.ReadableStream).setEncoding("utf8").on("data", (chunk: string) => { status += chunk; check(); });
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; check(); });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    child.once("error", (error) => reject(new Error(`cannot start the sandbox (is bubblewrap installed?): ${error.message}`)));
    child.once("close", () => reject(new Error(`sandbox stopped during start: ${stderr.trim()}`)));
    setTimeout(() => reject(new Error(`sandbox did not start in 30 s: ${stderr.trim()}`)), 30_000).unref();
  });
  // Hold the namespaces themselves, not the process number: a number can be reused after the sandbox is gone.
  const handles: number[] = [];
  const release = () => handles.splice(0).forEach((fd) => closeSync(fd));
  let entry: string[];
  try {
    const pid = await ready;
    entry = (["user", "mnt", "net", "pid", "ipc"] as const).map((kind) => {
      const fd = openSync(`/proc/${pid}/ns/${kind}`, "r");
      handles.push(fd);
      return `--${kind === "mnt" ? "mount" : kind}=/proc/${process.pid}/fd/${fd}`;
    });
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`sandbox stopped during start: ${stderr.trim()}`);
  } catch (error) {
    release();
    await stop();
    throw error;
  }
  return {
    command: {
      argv: inGroup(group, [
        "nsenter", ...entry, "--preserve-credentials",
        ...(appDir ? appCommand(appDir) : [NODE, join(REPO, "src", "standin", "host.ts")]), "nodejs", "--sdk-path", sdkPath,
      ]),
      env: appDir
        ? { ...INSIDE_ENV, ELECTRON_RUN_AS_NODE: "1", ELO_STATE: join(BOX_DIR, "elo-state.json") }
        : { ...INSIDE_ENV, STANDIN_STATE: join(BOX_DIR, "standin.json") },
      exactEnv: true,
    },
    limited: group !== null,
    async stop() {
      release();
      await stop();
    },
  };
}
