import { setTimeout as sleep } from "node:timers/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { Random } from "./prng.ts";
import type { GateState, TaskSite, TaskInstance } from "./types.ts";

export function esc(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function normalized(value: string): string {
  return value.trim().toLowerCase();
}

export function form(path: string, fields: string, button: string): string {
  return `<form method="post" action="${path}">${fields}<button>${button}</button></form>`;
}

export function link(path: string, label: string): string {
  return `<a href="${esc(path)}">${esc(label)}</a>`;
}

export function field(id: string, name: string, label: string, type: string | readonly string[] = "text", value = ""): string {
  const attrs = `id="${id}" name="${name}"`;
  let control: string;
  if (typeof type !== "string") {
    control = `<select ${attrs} required><option value="">Choose…</option>${type.map(option =>
      `<option${option === value ? " selected" : ""}>${esc(option)}</option>`).join("")}</select>`;
  } else if (type === "textarea") {
    control = `<textarea ${attrs} required>${esc(value)}</textarea>`;
  } else {
    control = `<input ${attrs} type="${type}" value="${esc(value)}" required>`;
  }
  return `<p><label for="${id}">${label}</label> ${control}</p>`;
}

export function radios(id: string, name: string, label: string, choices: string[], value = ""): string {
  return `<fieldset><legend>${label}</legend>${choices.map((v, i) =>
    `<input type="radio" id="${id}-${i}" name="${name}" value="${esc(v)}"${v === value ? " checked" : ""} required><label for="${id}-${i}">${esc(v)}</label>`).join(" ")}</fieldset>`;
}

interface Request {
  path: string;
  method: string;
  query: URLSearchParams;
  data: URLSearchParams;
  cookies: string[];
}

interface Reply {
  title?: string;
  html?: string;
  redirect?: string;
  cookie?: string;
  status?: number;
}

interface Run {
  instruction: string;
  handle(request: Request): Reply | undefined;
  reason(): string;
}

/** Far above what any task needs (a few dozen small forms). */
const MAX_REQUESTS = 2000;
const MAX_BODY_CHARS = 32_000;

export type SiteTransport = (url: URL, method: string, data: URLSearchParams, cookie: string) => Response;

interface LocalSite extends TaskSite {
  startInMemory(): SiteTransport;
}

export function site(family: string, setup: (random: Random, prefix: string) => Run): LocalSite {
  let server: Server | undefined;
  let origin = "";
  let active: { run: Run; instance: TaskInstance; prefix: string; delay: number; overlay: boolean; requests: number; firstRequestAt: number | null } | undefined;
  let gate: GateState = "open";
  let waiting: Array<() => void> = [];
  // Time the site has been open, added up: the wait at the start of a task counts only that.
  let openedMs = 0;
  let openSince: number | null = performance.now();
  const openTime = () => openedMs + (openSince === null ? 0 : performance.now() - openSince);
  const refusing = () => gate === "refuse";
  const setGate = (state: GateState) => {
    if (openSince !== null) openedMs += performance.now() - openSince;
    openSince = state === "open" ? performance.now() : null;
    gate = state;
    if (state !== "hold") for (const resume of waiting.splice(0)) resume();
  };
  function respond(url: URL, method: string, data: URLSearchParams, cookie: string) {
    const current = active;
    if (!current) return new Response(null, { status: 503 });
    const { run, prefix } = current;
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (method === "POST" && url.pathname === "/dismiss") {
      current.overlay = false;
      headers.set("Location", "/");
      return new Response(null, { status: 303, headers });
    }
    const fragment = method === "GET" && url.pathname === "/content.json";
    // The notice is in the way until it is dismissed: the server enforces it, the page only shows it.
    if (current.overlay && !fragment && !(method === "GET" && url.pathname === "/")) {
      return new Response("Dismiss the notice first", { status: 409, headers });
    }
    const reply = run.handle({ method, path: fragment ? "/" : url.pathname, query: url.searchParams,
      data, cookies: cookie.split(/;\s*/) });
    if (!reply) return new Response("Page not found", { status: 404, headers });
    if (reply.cookie) headers.set("Set-Cookie", reply.cookie);
    if (reply.redirect) {
      headers.set("Location", reply.redirect);
      return new Response(null, { status: 303, headers });
    }
    if (fragment) return Response.json({ html: reply.html }, { headers });
    const home = method === "GET" && url.pathname === "/";
    const content = home ? `<section id="${prefix}-content" aria-live="polite">Loading…</section>
<script>(async () => { const r = await fetch('/content.json' + location.search);
document.getElementById('${prefix}-content').innerHTML = (await r.json()).html; })();</script>` : reply.html;
    const modal = home && current.overlay ? `<dialog id="${prefix}-notice" aria-label="Cookie notice"><p>This site uses essential cookies.</p>
${form("/dismiss", "", "Dismiss notice")}</dialog><script>const notice = document.querySelector('dialog');
notice.oncancel = event => event.preventDefault(); notice.showModal();</script>` : "";
    headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(reply.title ?? family)}</title><style>
body{font:1rem/1.5 system-ui;color:#172f38;background:#f2f6f5;margin:0}.${prefix}{max-width:54rem;margin:2rem auto;padding:2rem;background:white;border-top:5px solid #206659}
label,legend{font-weight:600}input,select,textarea,button{font:inherit;padding:.4rem}button{background:#23564f;color:white;border:0;padding:.65rem 1rem;cursor:pointer}
a{color:#155e75} article,fieldset{padding:1rem;margin:1rem 0;border:1px solid #ccd8d6}dialog::backdrop{background:#142522c9}</style></head>
<body><main class="${prefix}"><h1>${esc(reply.title ?? family)}</h1>${content ?? ""}</main>${modal}</body></html>`, { status: reply.status ?? 200, headers });
  }
  return {
    family,
    startInMemory() {
      if (origin || server) throw new Error("Site already started");
      origin = "http://benchmark.test";
      return respond;
    },
    async start(port = 0) {
      if (origin || server) throw new Error("Site already started");
      server = createServer(async (req, res) => {
        try {
          // A request belongs to the run that was active when it arrived; one that straddles
          // the start of the next run must not touch that run's state.
          const arrivedDuring = active;
          // Before a run starts nothing is answered, and nothing is charged to the run about to start.
          if (refusing()) {
            res.writeHead(503, { Connection: "close" }).end();
            return;
          }
          // What a page sends is kept in this process, outside any sandbox: a run gets a budget.
          if (arrivedDuring && ++arrivedDuring.requests > MAX_REQUESTS) {
            res.writeHead(429, { Connection: "close" }).end();
            return;
          }
          let body = "";
          req.setEncoding("utf8");
          for await (const chunk of req) {
            body += chunk;
            if (body.length > MAX_BODY_CHARS) {
              res.writeHead(413, { Connection: "close" }).end();
              req.destroy();
              return;
            }
          }
          const url = new URL(req.url ?? "/", origin);
          // The site is slow to get ready, on the server, where a page script cannot skip it: from
          // the first request of a run, nothing but the empty home page is answered until the wait
          // is over, whichever address is asked. Only time with the site open counts towards it.
          const shell = req.method === "GET" && url.pathname === "/";
          if (arrivedDuring) arrivedDuring.firstRequestAt ??= openTime();
          const owed = () => (arrivedDuring && !shell ? (arrivedDuring.firstRequestAt as number) + arrivedDuring.delay - openTime() : 0);
          while (active === arrivedDuring && gate !== "refuse" && (gate === "hold" || owed() > 0)) {
            if (gate === "hold") await new Promise<void>((resume) => waiting.push(resume));
            else await sleep(Math.max(1, Math.min(owed(), 10)));
          }
          if (gate === "refuse") {
            res.writeHead(503).end();
            return;
          }
          if (active !== arrivedDuring) {
            res.writeHead(503).end();
            return;
          }
          const response = respond(url, req.method ?? "GET",
            new URLSearchParams(body), req.headers.cookie ?? "");
          res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
        } catch {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }
      });
      await new Promise<void>((resolve, reject) => server!.once("error", reject).listen(port, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing bound port");
      origin = `http://127.0.0.1:${address.port}`;
      return { origin };
    },
    prepare(seed) {
      if (!origin) throw new Error("Start the site before preparing it");
      const random = new Random(family + ":" + seed);
      const prefix = "s" + random.code();
      setGate("open");
      const delay = random.int(100, 600);
      const overlay = random.int(0, 1) === 1;
      const run = setup(random, prefix);
      const instance = { id: family + ":" + seed, family, seed, instruction: run.instruction, startUrl: origin + "/", timeoutMs: 120000 };
      active = { run, prefix, delay, overlay, instance, requests: 0, firstRequestAt: null };
      return { ...instance };
    },
    check(instance) {
      const reason = active && instance.id === active.instance.id && instance.family === family && instance.seed === active.instance.seed
        ? active.run.reason() : "instance_mismatch";
      return { pass: reason === "ok", reason };
    },
    gate: setGate,
    async stop() {
      setGate("open");
      const closing = server;
      active = undefined;
      origin = "";
      server = undefined;
      if (closing?.listening) {
        const closed = new Promise<void>((resolve, reject) => closing.close(err => err ? reject(err) : resolve()));
        // A browser that stays open between runs keeps its connections; do not wait for it to let go.
        closing.closeAllConnections();
        await closed;
      }
    },
  };
}
