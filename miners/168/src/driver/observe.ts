import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";

import { state } from "../state.js";
import { cdp, runtimeValue } from "../cdp-eval.js";
import {
  browserElo,
  browserSnapshotRefsToRefMap,
  drainBrowserEvents,
  ensureSession,
  isBrowserRuntime,
} from "../browser-runtime.js";
import { invokeElo } from "../elo-errors.js";
import { resolveElementCenter } from "../element-resolver.js";
import { resolveInPageFrames } from "./element-ops.js";
import { compactSnapshotResult } from "../snapshot-result.js";
import {
  browserRefMap,
  ensureRefMapForRef,
  registerSnapshotForRefRefresh,
} from "../ref-state.js";

export type SnapshotOptions = {
  scope?: "only_within_viewport" | "full_page" | "subtree";
  root?: number;
  includeActionMarks?: boolean;
  includeStableLocator?: boolean;
};

type ScreenshotClip = {
  x: number;
  y: number;
  width: number;
  height: number;
  scale?: number;
};

export type ScreenshotScale = "css";

export type CaptureScreenshotOptions = {
  full?: boolean;
  raw?: boolean;
  clip?: ScreenshotClip;
  scale?: ScreenshotScale;
};

export async function drainEvents() {
  const sessionId = isBrowserRuntime() ? await ensureSession() : undefined;
  return drainBrowserEvents(sessionId);
}

export async function snapshot(options: SnapshotOptions = {}) {
  const result: any = await invokeElo("snapshot", () =>
    browserElo().snapshot(options),
  );
  compactSnapshotResult(result);
  browserSnapshotRefsToRefMap(browserRefMap, result.refs || []);
  return result;
}

registerSnapshotForRefRefresh(() => snapshot());

export const snapshotRaw = snapshot;

/**
 * Return snapshot content with agent-friendly defaults.
 * @param {{scope?: "only_within_viewport"|"full_page"|"subtree", root?: number, includeActionMarks?: boolean, includeStableLocator?: boolean}} [options]
 * @returns {Promise<string>}
 */
export async function snapshotText(options: SnapshotOptions = {}) {
  const result = await snapshot({
    scope: options.scope ?? "full_page",
    ...(options.root === undefined ? {} : { root: options.root }),
    includeActionMarks: options.includeActionMarks ?? true,
    includeStableLocator: options.includeStableLocator ?? true,
  });
  return result.content || "";
}

export async function elementCenter(selectorOrRef) {
  await ensureRefMapForRef(selectorOrRef);
  return resolveInPageFrames(selectorOrRef, (iframeSessions) =>
    resolveElementCenter(
      { sendRaw: cdp },
      undefined,
      browserRefMap,
      selectorOrRef,
      iframeSessions,
    ),
  );
}

/**
 * Directory and name for a screenshot taken without an explicit path.
 *
 * The embedded host runs every script in one long-lived Node process, giving
 * each run its own `globalThis` but sharing `process.env`, `os.tmpdir()` and
 * the pid. A host that needs per-run output sets
 * `globalThis.ELO_BROWSER_OUTPUT_DIR` to an absolute directory; a random
 * six-digit suffix keeps concurrent runs in the shared default directory from
 * overwriting each other while staying short enough to read back easily.
 */
function defaultScreenshotPath(): string {
  const outputDir = (globalThis as { ELO_BROWSER_OUTPUT_DIR?: unknown })
    .ELO_BROWSER_OUTPUT_DIR;
  let directory = tmpdir();
  if (outputDir !== undefined) {
    // Same rule as an explicit screenshot path: the Node context does not run
    // in the caller's working directory, so a relative directory would land
    // somewhere unexpected (or fail with EPERM on Windows).
    if (
      typeof outputDir !== "string" ||
      outputDir.length === 0 ||
      !isAbsolute(outputDir)
    ) {
      throw new TypeError(
        "globalThis.ELO_BROWSER_OUTPUT_DIR must be an absolute directory path",
      );
    }
    directory = outputDir;
  }
  // Only a screenshot with no explicit path needs random bytes. Use
  // Node's Web Crypto on demand and reject the last incomplete range
  // to give all six-digit names the same probability.
  const word = new Uint32Array(1);
  do {
    globalThis.crypto.getRandomValues(word);
  } while (word[0] >= Math.floor(2 ** 32 / 1_000_000) * 1_000_000);
  const suffix = String(word[0] % 1_000_000).padStart(6, "0");
  return join(directory, `elo-browser-shot-${suffix}.png`);
}

export async function captureScreenshot(
  path?: string,
  options: CaptureScreenshotOptions = {},
) {
  assertScreenshotScale(options.scale);
  const sessionId = isBrowserRuntime() ? await ensureSession() : undefined;
  return captureScreenshotForSession(path, options, sessionId);
}

/**
 * Capture a screenshot through one explicit target session. Page objects use
 * this entry point so another active tab cannot affect evaluation or capture.
 */
export async function captureScreenshotForSession(
  path?: string,
  options: CaptureScreenshotOptions = {},
  sessionId?: string,
) {
  assertScreenshotScale(options.scale);
  const outputPath = path ?? defaultScreenshotPath();
  const full = options.full ?? false;
  // CSS-pixel sizing is the default and the only declarative scale mode. Keep
  // the legacy raw flag as an internal compatibility escape hatch.
  const scale = options.scale ?? "css";
  const raw = scale === "css" ? false : (options.raw ?? false);
  const params: any = {
    format: "png",
    captureBeyondViewport: full,
  };
  if (raw) {
    if (options.clip) {
      params.clip = { ...options.clip };
    }
  } else {
    const dprExpression = "window.devicePixelRatio";
    const dpr =
      Number(
        runtimeValue(
          await cdp(
            "Runtime.evaluate",
            {
              expression: dprExpression,
              returnByValue: true,
            },
            sessionId,
          ),
          dprExpression,
        ),
      ) || 1;
    const cssScale = 1 / dpr;
    if (options.clip) {
      params.clip = { scale: cssScale, ...options.clip };
    } else {
      const infoExpression =
        "({url:location.href,title:document.title,w:innerWidth,h:innerHeight,sx:scrollX,sy:scrollY,pw:document.documentElement.scrollWidth,ph:document.documentElement.scrollHeight})";
      const info = runtimeValue(
        await cdp(
          "Runtime.evaluate",
          {
            expression: infoExpression,
            returnByValue: true,
          },
          sessionId,
        ),
        infoExpression,
      );
      params.clip = {
        // CDP interprets clip coordinates in the page's document coordinate
        // space. A viewport screenshot therefore starts at the current scroll
        // offset, while a full-page screenshot still starts at the document
        // origin.
        x: full ? 0 : info.sx,
        y: full ? 0 : info.sy,
        width: full ? info.pw : info.w,
        height: full ? info.ph : info.h,
        scale: cssScale,
      };
    }
  }
  const result = await cdp("Page.captureScreenshot", params, sessionId);
  await mkdir(dirname(outputPath), { recursive: true });
  await state.writeFile(outputPath, Buffer.from(result.data, "base64"));
  return outputPath;
}

function assertScreenshotScale(
  scale: unknown,
): asserts scale is ScreenshotScale | undefined {
  if (scale !== undefined && scale !== "css") {
    throw new TypeError("captureScreenshot scale must be css");
  }
}
