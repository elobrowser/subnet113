/**
 * Static check of a submission against the baseline: it may not reach for capabilities
 * the baseline file at the same path does not already use.
 *
 * This is a first filter that gives miners a clear reason early. It is not the security
 * boundary: that is the sandbox the evaluation runs in (src/sandbox: no network, fresh environment).
 */
import type { SubmissionFile } from "./archive.ts";

const FORBIDDEN_MODULES = [
  "child_process",
  "net",
  "tls",
  "dgram",
  "http",
  "https",
  "http2",
  "dns",
  "worker_threads",
  "cluster",
  "vm",
  "inspector",
];

const PATTERNS: Array<{ rule: string; pattern: RegExp }> = [
  ...FORBIDDEN_MODULES.map((name) => ({
    rule: `module:${name}`,
    pattern: new RegExp(`["'\`](?:node:)?${name}(?:/[a-z_]+)?["'\`]`, "g"),
  })),
  { rule: "global:fetch", pattern: /\bfetch\s*\(/g },
  { rule: "global:WebSocket", pattern: /\bWebSocket\b/g },
  { rule: "global:XMLHttpRequest", pattern: /\bXMLHttpRequest\b/g },
  { rule: "global:eval", pattern: /\beval\s*\(/g },
  { rule: "global:Function", pattern: /\bnew\s+Function\b/g },
  { rule: "clock", pattern: /\b(?:Date\.now|performance\.now)\s*=[^=]/g },
];


function counts(text: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const { rule, pattern } of PATTERNS) {
    const found = text.match(pattern)?.length ?? 0;
    if (found > 0) result.set(rule, found);
  }
  return result;
}

export interface Violation {
  path: string;
  rule: string;
  /** How many more uses than the baseline file has. */
  extra: number;
}

/** `baseline` maps a path to the baseline file's text; a path missing from it is a new file. */
export function checkRedlines(files: SubmissionFile[], baseline: (path: string) => string | undefined): Violation[] {
  const violations: Violation[] = [];
  for (const file of files) {
    // Every file under src/ is code (the archive format allows nothing else there).
    if (!file.path.startsWith("src/")) continue;
    const before = counts(baseline(file.path) ?? "");
    for (const [rule, found] of counts(file.data.toString("utf8"))) {
      const extra = found - (before.get(rule) ?? 0);
      if (extra > 0) violations.push({ path: file.path, rule, extra });
    }
  }
  return violations;
}
