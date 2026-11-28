#!/usr/bin/env node
/**
 * Stand-in for `elo-browser nodejs --sdk-path <bundle>` on Linux.
 *
 * The real command is provided by the browser app: it injects `globalThis.elo`
 * (native bindings), loads the agent layer bundle and runs the script from stdin.
 * This file does the same with bindings implemented over a plain Chromium
 * (see browser.ts). Usage:
 *
 *   STANDIN_STATE=<state file> node host.ts nodejs --sdk-path <bundle> [-e <code>] < script
 */
import { pathToFileURL } from "node:url";
import { readState, writeState } from "./browser.ts";
import type { StandinSpace, StandinState } from "./browser.ts";

type Json = Record<string, unknown>;

const PRIVATE_ID_BASE = 1_000_000_000;
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "tab",
]);
const SKIPPED_ROLES = new Set(["none", "generic", "InlineTextBox", "LineBreak"]);

function eloError(message: string, code: string): Error & { error_code: string } {
  return Object.assign(new Error(message), { error_code: code });
}

function invalidArgument(message: string): TypeError & { error_code: string } {
  return Object.assign(new TypeError(message), { error_code: "ELO_INVALID_ARGUMENT" });
}

class Channel {
  #socket: WebSocket;
  #nextPrivateId = PRIVATE_ID_BASE;
  #pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  #privateSessions = new Set<string>();
  onMessage: ((raw: string) => void) | undefined;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => this.#receive(String(event.data)));
  }

  static async open(url: string): Promise<Channel> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("cannot reach stand-in browser")), {
        once: true,
      });
    });
    return new Channel(socket);
  }

  #receive(raw: string): void {
    const message = JSON.parse(raw) as { id?: number; sessionId?: string; result?: Json; error?: { message: string } };
    if (typeof message.id === "number" && message.id >= PRIVATE_ID_BASE) {
      const waiter = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      if (!waiter) return;
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result ?? {});
      return;
    }
    if (message.sessionId && this.#privateSessions.has(message.sessionId)) return;
    const deliver = this.onMessage;
    if (deliver) setImmediate(() => deliver(raw));
  }

  /** A command of the host itself; its response never reaches the agent layer. */
  call(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = this.#nextPrivateId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** Run `work` with a session the agent layer cannot see. */
  async withPrivateSession<T>(targetId: string, work: (sessionId: string) => Promise<T>): Promise<T> {
    const attached = await this.call("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId);
    this.#privateSessions.add(sessionId);
    try {
      return await work(sessionId);
    } finally {
      await this.call("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }

  sendRaw(message: string): void {
    this.#socket.send(message);
  }

  close(): void {
    this.#socket.close();
  }
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  childIds?: string[];
  backendDOMNodeId?: number;
  properties?: Array<{ name: string; value: { value?: unknown } }>;
}

interface SnapshotRef {
  backendNodeId: number;
  role: string;
  name: string;
}

function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\s+/g, " ").trim()}"`;
}

function renderSnapshot(nodes: AxNode[], interactiveOnly: boolean): { content: string; refs: SnapshotRef[] } {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const lines: string[] = ["root"];
  const refs: SnapshotRef[] = [];
  const visit = (node: AxNode, depth: number): void => {
    const role = node.role?.value ?? "";
    const name = String(node.name?.value ?? "");
    let childDepth = depth;
    const structural = node.ignored || SKIPPED_ROLES.has(role) || role === "RootWebArea";
    if (!structural) {
      const interactive = INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId !== undefined;
      if (role === "StaticText") {
        if (!interactiveOnly && name.trim()) lines.push(`${"  ".repeat(depth)}text ${quote(name)}`);
        return;
      }
      if (interactive || !interactiveOnly) {
        let line = `${"  ".repeat(depth)}${role}`;
        if (name.trim()) line += ` ${quote(name)}`;
        const value = node.value?.value;
        if (value !== undefined && String(value) !== "") line += ` value=${quote(String(value))}`;
        for (const property of node.properties ?? []) {
          if ((property.name === "checked" || property.name === "selected" || property.name === "disabled") && property.value.value === true) {
            line += ` ${property.name}`;
          }
        }
        if (interactive) {
          line += ` [ref=${node.backendDOMNodeId}]`;
          refs.push({ backendNodeId: node.backendDOMNodeId as number, role, name });
        }
        lines.push(line);
        childDepth = depth + 1;
      }
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) visit(child, childDepth);
    }
  };
  const root = nodes[0];
  if (root) visit(root, 1);
  return { content: `${lines.join("\n")}\n`, refs };
}

function createEgo(channel: Channel, stateFile: string) {
  let state: StandinState = readState(stateFile);
  let selected: number | undefined;
  const save = () => writeState(stateFile, state);
  const reload = () => {
    state = readState(stateFile);
  };
  const space = (): StandinSpace | undefined => state.spaces.find((item) => item.id === selected);
  const notSelected = { error: "Task space not selected", error_code: "ELO_TASK_SPACE_NOT_SELECTED" };
  const userInControl = { error: "manual_takeover", error_code: "ELO_TASK_SPACE_USER_IN_CONTROL" };
  const describe = (item: StandinSpace) => ({ taskId: item.name, id: item.id, name: item.name });

  const pagesOf = async (item: StandinSpace) => {
    const { targetInfos } = (await channel.call("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string; title: string; browserContextId?: string }>;
    };
    return targetInfos.filter((info) => info.type === "page" && info.browserContextId === item.browserContextId);
  };

  const elo = {
    onCDPMessage: undefined as ((raw: string) => void) | undefined,
    onSendCDPMessageError: undefined as ((message: string, code: string) => void) | undefined,

    async getBrowserVersion() {
      return { currentVersion: "standin-chromium", updateAvailable: false };
    },
    async listProfiles() {
      return { profiles: [{ id: "Default", name: "Default", isDefault: true }] };
    },
    useTaskSpace(id: unknown) {
      if (typeof id !== "number") throw invalidArgument("useTaskSpace(id): id must be a number");
      selected = id;
      return id;
    },
    async listTaskSpaces() {
      reload();
      return {
        taskSpaces: state.spaces.map((item) => ({
          ...describe(item),
          createdBy: "agent",
          ownership: item.ownership,
          recentTabTitles: [],
        })),
      };
    },
    async createTaskSpace(name: unknown) {
      if (typeof name !== "string" || !name) throw invalidArgument("createTaskSpace(name): name must be a non-empty string");
      reload();
      const context = await channel.call("Target.createBrowserContext", { disposeOnDetach: false });
      const browserContextId = String(context.browserContextId);
      const created = await channel.call("Target.createTarget", { url: "about:blank", browserContextId });
      const item: StandinSpace = {
        id: state.nextSpaceId++,
        name,
        browserContextId,
        ownership: "agent",
        activeTargetId: String(created.targetId),
      };
      state.spaces.push(item);
      save();
      return describe(item);
    },
    async claimTaskSpace(id: unknown) {
      reload();
      const item = state.spaces.find((candidate) => candidate.id === id);
      if (!item) return { error: "Task space not found", error_code: "ELO_TASK_SPACE_NOT_FOUND" };
      item.ownership = "agent";
      save();
      return describe(item);
    },
    async closeTaskSpace() {
      const item = space();
      if (!item) return notSelected;
      await channel.call("Target.disposeBrowserContext", { browserContextId: item.browserContextId }).catch(() => {});
      state.spaces = state.spaces.filter((candidate) => candidate.id !== item.id);
      save();
      return {};
    },
    async completeTaskSpace() {
      return space() ? {} : notSelected;
    },
    async handOffTaskSpace() {
      const item = space();
      if (!item) return notSelected;
      item.ownership = "user";
      save();
      return {};
    },
    async takeOverTaskSpace() {
      const item = space();
      if (!item) return notSelected;
      item.ownership = "agent";
      save();
      return {};
    },
    async setAgentTaskState() {
      return space() ? {} : notSelected;
    },
    async animationHighlightMouseToPosition() {
      return {};
    },
    async createTab(url: unknown) {
      if (typeof url !== "string") throw invalidArgument("createTab(url): url must be a string");
      const item = space();
      if (!item) return notSelected;
      if (item.ownership !== "agent") return userInControl;
      const created = await channel.call("Target.createTarget", { url, browserContextId: item.browserContextId });
      item.activeTargetId = String(created.targetId);
      save();
      return { targetId: item.activeTargetId };
    },
    async listTabs() {
      const item = space();
      if (!item) return notSelected;
      if (item.ownership !== "agent") return userInControl;
      const pages = await pagesOf(item);
      return {
        tabs: pages.map((info, index) => ({
          index,
          targetId: info.targetId,
          url: info.url,
          title: info.title,
          active: info.targetId === item.activeTargetId,
        })),
      };
    },
    async snapshot(options: { interactiveOnly?: boolean; maxResultLength?: number } = {}) {
      const item = space();
      if (!item) throw eloError("Task space not selected", "ELO_TASK_SPACE_NOT_SELECTED");
      if (item.ownership !== "agent") throw eloError("manual_takeover", "ELO_TASK_SPACE_USER_IN_CONTROL");
      const pages = await pagesOf(item);
      const target = pages.find((info) => info.targetId === item.activeTargetId) ?? pages[0];
      if (!target) throw eloError("No tab in task space", "ELO_WEB_CONTENTS_UNAVAILABLE");
      const result = await channel.withPrivateSession(target.targetId, async (sessionId) => {
        const tree = (await channel.call("Accessibility.getFullAXTree", {}, sessionId)) as { nodes: AxNode[] };
        return renderSnapshot(tree.nodes, options.interactiveOnly === true);
      });
      const limit = options.maxResultLength ?? 0;
      if (limit > 0 && result.content.length > limit) result.content = result.content.slice(0, limit);
      return result;
    },
    sendCDPMessage(message: unknown) {
      if (typeof message !== "string") throw invalidArgument("sendCDPMessage(message): message must be a string");
      const item = space();
      const fail = (text: string, code: string) => {
        const handler = elo.onSendCDPMessageError;
        if (typeof handler === "function") setImmediate(() => handler(text, code));
      };
      if (!item) return fail("Task space not selected", "ELO_TASK_SPACE_NOT_SELECTED");
      if (item.ownership !== "agent") return fail("The task is under user control", "ELO_TASK_SPACE_USER_IN_CONTROL");
      const parsed = JSON.parse(message) as { method?: string; params?: { targetId?: string } };
      if (parsed.method === "Target.activateTarget" && parsed.params?.targetId) {
        item.activeTargetId = parsed.params.targetId;
        save();
      }
      channel.sendRaw(message);
      return undefined;
    },
  };
  channel.onMessage = (raw) => {
    if (typeof elo.onCDPMessage === "function") elo.onCDPMessage(raw);
  };
  return elo;
}

async function readStdin(): Promise<string> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] !== "nodejs") {
    process.stderr.write("usage: host.ts nodejs --sdk-path <bundle> [-e <code>]\n");
    return 2;
  }
  const sdkIndex = argv.indexOf("--sdk-path");
  const sdkPath = sdkIndex >= 0 ? argv[sdkIndex + 1] : undefined;
  const stateFile = process.env.STANDIN_STATE;
  if (!sdkPath || !stateFile) {
    process.stderr.write("--sdk-path and STANDIN_STATE are required\n");
    return 2;
  }
  const inlineIndex = argv.indexOf("-e");
  const code = inlineIndex >= 0 ? (argv[inlineIndex + 1] ?? "") : await readStdin();

  const channel = await Channel.open(readState(stateFile).wsUrl);
  (globalThis as Record<string, unknown>).elo = createEgo(channel, stateFile);
  await import(pathToFileURL(sdkPath).href);

  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (body: string) => () => Promise<void>;
  let exitCode = 0;
  try {
    await new AsyncFunction(code)();
  } catch (error) {
    exitCode = 1;
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    (globalThis.console as Console).error(text);
  }
  channel.close();
  return exitCode;
}

process.exitCode = await main();
