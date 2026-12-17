import { outline, positionOf } from "./js-outline.js";

import { formatCliLogValue } from "./format.js";
import * as helpers from "./helpers.js";
import { addPageContextHint } from "./page-context-guard.js";
import {
  bufferOutput,
  createRoundConsole,
  flushSink,
  resetSink,
} from "./output-sink.js";

type WritableLike = {
  write(chunk: string): unknown;
};

type ReadableLike = {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type RunMainOptions = {
  argv?: string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: ReadableLike;
  stdinText?: string;
};

export const HELP = `elo-browser

Read the elo-browser skill for the default workflow and examples.

Typical usage:
  elo-browser <<'JS'
  const task = await taskSpace('demo')
  const page = task.page('p1')
  await page.goto('https://example.com')
  console.log(await page.snapshot())
  JS

Helpers are pre-imported and the browser connection is prepared automatically.
`;

export const USAGE = `Usage:
  elo-browser <<'JS'
  const task = await taskSpace('demo')
  const page = task.page('p1')
  await page.goto('https://example.com')
  console.log(await page.snapshot())
  JS
`;

export async function runMain(options: RunMainOptions = {}) {
  const argv = options.argv || process.argv.slice(2);
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;

  if (argv[0] === "-h" || argv[0] === "--help") {
    write(stdout, HELP);
    return 0;
  }
  if (argv.length > 0) {
    write(stderr, USAGE);
    return 2;
  }

  const code =
    options.stdinText !== undefined
      ? options.stdinText
      : await readAll(options.stdin || process.stdin);
  if (!code.trim()) {
    write(stderr, USAGE);
    return 2;
  }

  await execute(code, stdout);
  return 0;
}

async function execute(code: string, stdout: WritableLike) {
  resetSink();
  const context = await executionContext();
  // Helpers remain globally visible for loaded agent modules, but console is a
  // lexical round parameter so the CLI never replaces Node's process console.
  const globalHelpers = { ...context };
  delete globalHelpers.console;
  Object.assign(globalThis, globalHelpers);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const names = Object.keys(context);
  const values = Object.values(context);
  let fn: (...args: unknown[]) => Promise<unknown>;
  try {
    fn = new AsyncFunction(...names, `"use strict";\n${code}`);
  } catch (error) {
    flushSink(stdout, true);
    throw userScriptSyntaxError(code, error);
  }
  try {
    await fn(...values);
  } catch (error) {
    // The thrown Error surfaces the hard-stop message on its own, so flush as a thrown
    // completion (drop the buffer, stay silent) and let it propagate.
    flushSink(stdout, true);
    throw addPageContextHint(error);
  }
  flushSink(stdout, false);
}

function userScriptSyntaxError(code: string, original: unknown): SyntaxError {
  const originalMessage =
    original instanceof Error ? original.message : String(original);
  const offset = syntaxFaultOffset(code);
  if (offset !== null) {
    const { line, column } = positionOf(code, offset);
    const sourceLine = code.split(/\r?\n/)[line - 1] ?? "";
    const error = new SyntaxError(
      `Browser script syntax error at line ${line}, column ${column + 1}: ${originalMessage}\n` +
        `${line} | ${sourceLine}\n` +
        `${" ".repeat(String(line).length + 3 + column)}^`,
    );
    (error as SyntaxError & { cause?: unknown }).cause = original;
    return error;
  }
  return original instanceof SyntaxError
    ? original
    : new SyntaxError(originalMessage);
}

/**
 * Where a script that V8 refused goes wrong. V8 gives no position for source
 * compiled this way. A bracket or literal left open is found by reading the
 * script's outline. Otherwise the script is taken one top-level statement at
 * a time, each compiled on its own and never run: the first stretch that
 * does not compile, however far it is extended, starts at the fault.
 */
function syntaxFaultOffset(code: string): number | null {
  const { fault, seams } = outline(code);
  if (fault) return fault.offset;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const compiles = (text: string) => {
    try {
      new AsyncFunction(`"use strict";\n${text}`);
      return true;
    } catch {
      return false;
    }
  };
  let start = 0;
  for (let next = 1; next <= seams.length; next++) {
    const end = next < seams.length ? seams[next]! : code.length;
    if (compiles(code.slice(seams[start]!, end))) start = next;
  }
  if (start >= seams.length) return null;
  const from = seams[start]!;
  const lead = code.slice(from).search(/\S/);
  return lead < 0 ? null : from + lead;
}

export async function executionContext() {
  const agentHelpers = await helpers.loadAgentHelpers();
  // Single source of truth for the agent-facing surface: the same helperContext()
  // that installEloSdk() exposes in the browser runtime, so the CLI and SDK paths
  // cannot drift apart (and `help` exists in both).
  const context: Record<string, any> = helpers.helperContext(agentHelpers);
  context.cliLog = (...args: unknown[]) => {
    // Buffer rather than write through; execute() flushes (or discards on hard stop)
    // once the script settles. Keeps the CLI path identical to the SDK path.
    bufferOutput(`${args.map(formatCliLogValue).join(" ")}\n`);
  };
  // A lexical parameter shadows Node's global console without mutating it.
  context.console = createRoundConsole();
  return context;
}

function readAll(stream: ReadableLike) {
  return new Promise<string>((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
    });
    stream.on("end", () => resolve(data));
    stream.on("error", reject);
  });
}

function write(stream: WritableLike, text: string) {
  stream.write(text);
}
