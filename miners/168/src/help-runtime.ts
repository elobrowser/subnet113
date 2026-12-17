import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  PUBLIC_API_SCHEMA,
  publicApiEntry,
  type PublicApiEntry,
} from "./public-api-schema.js";

type ParamInfo = {
  name: string;
  type: string | null;
  description: string | null;
  optional: boolean;
  rest: boolean;
  default: string | null;
};

export type HelperDoc = {
  name: string;
  signature: string;
  description: string | null;
  params: ParamInfo[];
  returns: string | null;
  async: boolean;
  public?: boolean;
};

let cache: Map<string, HelperDoc> | null = null;

export function help(
  helpers: Record<string, unknown>,
  ...names: string[]
): HelperDoc | HelperDoc[] | string {
  const docs = getDocsMap();
  if (names.length === 0) {
    return PUBLIC_API_SCHEMA.map(publicEntryToHelpDoc);
  }
  if (names[0] === "legacy") {
    if (names.length === 1) {
      return [...docs.values()].filter(
        (doc) => doc.name in helpers && !publicApiEntry(doc.name),
      );
    }
    return helpLegacyNames(docs, names.slice(1));
  }
  if (names.length === 1) {
    const publicEntry = findPublicEntry(names[0]);
    if (publicEntry) return publicEntryToHelpDoc(publicEntry);
    if (names[0] in helpers) {
      return `Legacy helper hidden from default help: ${names[0]}. Use help("legacy", "${names[0]}").`;
    }
    return `Unknown helper: ${names[0]}`;
  }
  return names.map((name) => {
    const publicEntry = findPublicEntry(name);
    if (publicEntry) return publicEntryToHelpDoc(publicEntry);
    return {
      name,
      signature: name,
      description: `Legacy helper hidden from default help. Use help("legacy", "${name}").`,
      params: [],
      returns: null,
      async: false,
    };
  });
}

export function formatHelp(doc: HelperDoc): string {
  const lines: string[] = [];
  if (doc.public) {
    lines.push(doc.name, "");
  }
  if (doc.description) {
    lines.push(doc.description);
  }
  for (const p of doc.params) {
    const opt = p.optional ? "?" : "";
    const type = p.type ? `: ${p.type}` : "";
    const desc = p.description ? ` — ${p.description}` : "";
    const def = p.default ? ` (default: ${p.default})` : "";
    lines.push(
      `@param ${p.rest ? "..." : ""}${p.name}${opt}${type}${desc}${def}`,
    );
  }
  if (doc.returns) {
    lines.push(`@returns ${doc.returns}`);
  }
  lines.push("");
  lines.push(doc.signature);
  return lines.join("\n");
}

// Legacy helper docs come from the bundle's own text. Each helper is a
// top-level function declaration with its JSDoc block directly above it, so
// a declaration is found by name and read in place.
function getDocsMap(): Map<string, HelperDoc> {
  if (cache) return cache;
  cache = new Map();
  const source = readSelf();
  if (!source) return cache;
  const declaration = /^(async\s+)?function\s*\*?\s*([\w$]+)\s*\(/gm;
  for (let found = declaration.exec(source); found; found = declaration.exec(source)) {
    const name = found[2];
    const list = parameterList(source, declaration.lastIndex);
    if (list === null) continue;
    const parsed = jsDocAbove(source, found.index);
    const isAsync = Boolean(found[1]);
    const params = list.map((text) => {
      const info = describeParam(text);
      const noted = parsed?.params.find((item) => item.name === info.name);
      return { ...info, type: noted?.type || null, description: noted?.description || null };
    });
    const paramSig = params
      .map((p) => `${p.rest ? "..." : ""}${p.name}${p.optional ? "?" : ""}`)
      .join(", ");
    const retStr = parsed?.returns || (isAsync ? "Promise<...>" : null);
    cache.set(name, {
      name,
      signature: `${name}(${paramSig})${retStr ? ` → ${retStr}` : ""}`,
      description: parsed?.description || null,
      params,
      returns: retStr,
      async: isAsync,
    });
  }
  // `const alias = helper;` shares the helper's documentation.
  const alias = /^(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*;?\s*$/gm;
  for (let found = alias.exec(source); found; found = alias.exec(source)) {
    const existing = cache.get(found[2]);
    if (existing && !cache.has(found[1])) cache.set(found[1], { ...existing, name: found[1] });
  }
  return cache;
}

/** The parameters between a `(` that ended at `from` and its `)`, split at top-level commas. */
function parameterList(source: string, from: number): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = from;
  for (let index = from; index < source.length; index++) {
    const char = source[index];
    if (char === '"' || char === "'" || char === "`") {
      for (index++; index < source.length && source[index] !== char; index++) {
        if (source[index] === "\\") index++;
      }
    } else if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" && depth === 0) {
      const tail = source.slice(start, index).trim();
      if (tail) parts.push(tail);
      return parts;
    } else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      parts.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  return null;
}

function jsDocAbove(source: string, declarationAt: number): ParsedJSDoc | null {
  const above = source.slice(0, declarationAt).trimEnd();
  if (!above.endsWith("*/")) return null;
  const open = above.lastIndexOf("/*");
  // The block must sit on the line right above the declaration.
  if (open < 0 || source.slice(above.length, declarationAt).split("\n").length !== 2) return null;
  return parseJSDoc(above.slice(open + 2, -2));
}

function describeParam(text: string): {
  name: string;
  optional: boolean;
  rest: boolean;
  default: string | null;
} {
  if (text.startsWith("...")) return { ...describeParam(text.slice(3).trim()), rest: true, optional: true };
  if (text.startsWith("{") || text.startsWith("[")) {
    const close = matchingClose(text);
    const pattern = text.slice(0, close + 1);
    const rest = text.slice(close + 1).trim();
    const name = pattern.startsWith("[")
      ? "[...]"
      : `{${parameterNames(pattern.slice(1, -1)).join(", ")}}`;
    return rest.startsWith("=")
      ? { name, optional: true, rest: false, default: defaultText(rest.slice(1).trim()) }
      : { name, optional: false, rest: false, default: null };
  }
  const equals = text.indexOf("=");
  if (equals < 0) return { name: text || "?", optional: false, rest: false, default: null };
  return {
    name: text.slice(0, equals).trim() || "?",
    optional: true,
    rest: false,
    default: defaultText(text.slice(equals + 1).trim()),
  };
}

function matchingClose(text: string): number {
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    if ("([{".includes(text[index]!)) depth++;
    else if (")]}".includes(text[index]!) && --depth === 0) return index;
  }
  return text.length - 1;
}

function parameterNames(inner: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let start = 0;
  const push = (end: number) => {
    const key = inner.slice(start, end).trim().match(/^(?:\.\.\.)?([\w$]+)/)?.[1];
    if (inner.slice(start, end).trim()) names.push(key ?? "?");
  };
  for (let index = 0; index < inner.length; index++) {
    if ("([{".includes(inner[index]!)) depth++;
    else if (")]}".includes(inner[index]!)) depth--;
    else if (inner[index] === "," && depth === 0) {
      push(index);
      start = index + 1;
    }
  }
  push(inner.length);
  return names;
}

function defaultText(text: string): string {
  if (text.startsWith("{")) return "{}";
  if (text.startsWith("[")) return "[]";
  const quote = text[0];
  if ((quote === '"' || quote === "'") && text.endsWith(quote) && text.length > 1) {
    return JSON.stringify(text.slice(1, -1));
  }
  if (/^-?\d[\d._]*$/.test(text)) return JSON.stringify(Number(text.replaceAll("_", "")));
  if (/^[\w$]+$/.test(text)) return text === "true" || text === "false" || text === "null" ? text : text;
  return "...";
}

function helpLegacyNames(
  docs: Map<string, HelperDoc>,
  names: string[],
): HelperDoc | HelperDoc[] | string {
  const resolved = names
    .map((name) => docs.get(name))
    .filter(Boolean) as HelperDoc[];
  if (resolved.length !== names.length) {
    const missing = names.find((name) => !docs.has(name));
    return `Unknown legacy helper: ${missing}`;
  }
  return resolved.length === 1 ? resolved[0] : resolved;
}

function findPublicEntry(name: string): PublicApiEntry | undefined {
  const normalized = name
    .replace(/^task\./, "TaskSpace.")
    .replace(/^page\./, "Page.");
  return publicApiEntry(normalized);
}

function publicEntryToHelpDoc(entry: PublicApiEntry): HelperDoc {
  const options = entry.options
    ? Object.entries(entry.options)
        .map(([name, specification]) => {
          const values = specification.values
            ? ` (${specification.values.join(" | ")})`
            : "";
          return `${name}${values}: ${specification.description}`;
        })
        .join(" ")
    : "";
  return {
    name: entry.name,
    signature: entry.signature,
    description: options
      ? `${entry.summary} Options: ${options}`
      : entry.summary,
    params: [],
    returns: null,
    async: entry.signature.startsWith("await "),
    public: true,
  };
}

function readSelf(): string | null {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    return readFileSync(selfPath, "utf-8");
  } catch {
    return null;
  }
}

type ParsedJSDoc = {
  description: string | null;
  params: Array<{
    name: string;
    type: string | null;
    description: string | null;
  }>;
  returns: string | null;
};

function parseJSDoc(raw: string): ParsedJSDoc {
  const lines = raw.split("\n").map((l) => l.replace(/^\s*\*\s?/, "").trim());
  const descLines: string[] = [];
  const params: ParsedJSDoc["params"] = [];
  let returns: string | null = null;

  for (const line of lines) {
    const paramMatch = line.match(
      /^@param\s+(?:\{([^}]*)\}\s+)?(\[?\w+\]?)(?:(?:\s+[-–—]\s*|\s+)(.+))?\s*$/,
    );
    if (paramMatch) {
      const name = paramMatch[2].replace(/^\[|\]$/g, "");
      params.push({
        name,
        type: paramMatch[1] || null,
        description: paramMatch[3] || null,
      });
      continue;
    }
    const returnsMatch = line.match(/^@returns?\s+(?:\{([^}]*)\}\s*)?(.*)/);
    if (returnsMatch) {
      returns = returnsMatch[1] || returnsMatch[2] || null;
      continue;
    }
    if (line.startsWith("@")) continue;
    if (line) descLines.push(line);
  }

  return {
    description: descLines.join(" ").trim() || null,
    params,
    returns,
  };
}
