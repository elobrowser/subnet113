/**
 * How an agent layer bundle is run. A "browser command" takes a script on stdin and runs it
 * with the agent layer loaded, the way `elo-browser nodejs --sdk-path <bundle>` does.
 */
import { spawn } from "node:child_process";

export interface BrowserCommand {
  argv: string[];
  env: Record<string, string>;
  cwd?: string;
  /** The process gets `env` and nothing from this machine (a command that runs inside the sandbox). */
  exactEnv?: boolean;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** null when the process was killed. */
  exitCode: number | null;
  ms: number;
  timedOut: boolean;
}

/** The real browser. `cli` is the command installed by the browser app. */
export function realBrowserCommand(sdkPath: string, cli = "elo-browser"): BrowserCommand {
  return { argv: [cli, "nodejs", "--sdk-path", sdkPath], env: {} };
}

/** Submitted code runs in this process: it gets these variables and nothing else from the evaluator. */
// The display variables let the command start the browser on Linux when it is not running yet.
const PASSED_ENV = ["PATH", "Path", "HOME", "LANG", "TMPDIR", "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
const MAX_OUTPUT_CHARS = 1_000_000;

export function execScript(command: BrowserCommand, script: string, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    const [file, ...args] = command.argv;
    const env: Record<string, string> = {};
    for (const name of command.exactEnv ? ["PATH"] : PASSED_ENV) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, command.env);
    // Own process group, so that a timeout also stops anything the agent layer started.
    const child = spawn(file as string, args, { env, cwd: command.cwd, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const killGroup = () => {
      try {
        if (!child.pid) child.kill("SIGKILL");
        else if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        // the group is already gone
      }
    };
    const finish = (exitCode: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Whatever the script left running in its process group ends with it: nothing works on after the clock stops.
      killGroup();
      resolve({ stdout, stderr, exitCode, ms: performance.now() - started, timedOut });
    };
    const timer = setTimeout(() => {
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null, true);
    }, Math.max(1, timeoutMs));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.slice(0, MAX_OUTPUT_CHARS - stdout.length);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.slice(0, MAX_OUTPUT_CHARS - stderr.length);
    });
    child.on("error", (error) => {
      stderr += error.message;
      finish(null, false);
    });
    child.on("close", (exitCode) => finish(exitCode, false));
    child.stdin.on("error", () => {});
    child.stdin.end(script);
  });
}
