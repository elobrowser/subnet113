/**
 * First process inside a box (see box.ts). Our own code, started before anything submitted:
 * it opens the one way out, a loopback port forwarded to the task site of this run, and then
 * starts the browser.
 *
 * The port answers the browser only. Scripts of the entry run in the same box and could connect
 * to it themselves, doing a task with plain requests and no browser at all; such a connection
 * is closed. Who connected is read from the kernel: the socket's owner must be the browser
 * process or one it started.
 *
 *   node inside.ts <site port> <bridge socket> <box dir> standin <chromium>
 *   node inside.ts <site port> <bridge socket> <box dir> app <app folder>
 *   The pass for the bridge socket arrives on standard input.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readState, startStandinBrowser } from "../standin/browser.ts";

const [port, socketPath, boxDir, kind, executable] = process.argv.slice(2);
if (!port || !socketPath || !boxDir || !executable || (kind !== "standin" && kind !== "app")) {
  throw new Error("usage: inside.ts <site port> <bridge socket> <box dir> standin|app <chromium or app folder>");
}
const sitePort = Number(port);

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const pass = Buffer.concat(chunks);

/** Start the browser app on a display of its own and wait until it accepts commands. */
async function startApp(appDir: string): Promise<number> {
  const display = ":99";
  spawn("Xvfb", [display, "-screen", "0", "1280x860x24", "-nolisten", "tcp"], { stdio: "ignore" });
  for (let waited = 0; !existsSync("/tmp/.X11-unix/X99"); waited += 20) {
    if (waited > 10_000) throw new Error("the display did not start in 10 s");
    await sleep(20);
  }
  const stateFile = join(boxDir as string, "elo-state.json");
  const child = spawn(join(appDir, "elo"), ["--no-sandbox"], {
    stdio: "ignore",
    env: { ...process.env, DISPLAY: display, ELO_STATE: stateFile, ELO_NO_CONNECT: "1" },
  });
  for (let waited = 0; !existsSync(stateFile); waited += 20) {
    if (child.exitCode !== null) throw new Error("the browser exited during start");
    if (waited > 30_000) throw new Error("the browser did not start in 30 s");
    await sleep(20);
  }
  return child.pid as number;
}

/** Unset until the browser runs; nothing that connects before then is the browser. */
let browserPid: number | undefined;

/** The browser process and everything it started. */
function browserProcesses(): string[] {
  const parents = new Map<string, string>();
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      // "pid (name) state ppid ...": the name may hold spaces and brackets, so read from its end.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      parents.set(pid, stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] as string);
    } catch {
      // gone in the meantime
    }
  }
  if (browserPid === undefined) return [];
  const root = String(browserPid);
  return [...parents.keys()].filter((pid) => {
    for (let at: string | undefined = pid, hops = 0; at && hops < 64; at = parents.get(at), hops++) if (at === root) return true;
    return false;
  });
}

/** Whether the connection that arrived from loopback port `clientPort` was opened by the browser. */
function fromBrowser(clientPort: number): boolean {
  const local = `0100007F:${clientPort.toString(16).toUpperCase().padStart(4, "0")}`;
  const remote = `0100007F:${sitePort.toString(16).toUpperCase().padStart(4, "0")}`;
  const row = readFileSync("/proc/net/tcp", "utf8").split("\n").map((line) => line.trim().split(/\s+/)).find((cells) => cells[1] === local && cells[2] === remote);
  const inode = row?.[9];
  if (!inode || inode === "0") return false;
  const wanted = `socket:[${inode}]`;
  for (const pid of browserProcesses()) {
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          if (readlinkSync(`/proc/${pid}/fd/${fd}`) === wanted) return true;
        } catch {
          // closed in the meantime
        }
      }
    } catch {
      // gone in the meantime
    }
  }
  return false;
}

const forward = createServer((inbound: Socket) => {
  inbound.on("error", () => inbound.destroy());
  if (inbound.remoteAddress !== "127.0.0.1" || !inbound.remotePort || !fromBrowser(inbound.remotePort)) return void inbound.destroy();
  const outbound = connect(socketPath);
  outbound.write(pass);
  inbound.on("error", () => outbound.destroy());
  outbound.on("error", () => inbound.destroy());
  inbound.pipe(outbound).pipe(inbound);
});
// The port is taken before the browser starts: the browser asks the kernel for free loopback
// ports of its own, and must never be handed this one.
await new Promise<void>((resolve, reject) => forward.once("error", reject).listen(sitePort, "127.0.0.1", resolve));
browserPid = kind === "app" ? await startApp(executable) : readState((await startStandinBrowser(boxDir, executable)).stateFile).pid;
process.stdout.write("ready\n");
