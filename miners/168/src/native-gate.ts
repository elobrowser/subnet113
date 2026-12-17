import { AsyncLocalStorage } from "node:async_hooks";

import { browserElo, ensureSession, foregroundState, forgetForeground, sessionOnWire } from "./browser-runtime.js";
import { invokeElo } from "./elo-errors.js";

// A fresh observation or a bounded single-tab hint can save activation.
const recentActive = Symbol("single active tab");
const observedActive = Symbol("active target observed");

type SpaceScope = {
  spaceId: number;
};

export type PageExecutionContext = SpaceScope & {
  targetId: string;
  sessionId: string;
  activeTargetVerified?: boolean;
};

type NativeGateServices = {
  selectSpace(spaceId: number, targetId?: string, reuse?: boolean): unknown | Promise<unknown>;
  ensureSession(targetId: string, timeoutMs?: number): Promise<string>;
};

export type WithPageOptions = {
  /** Budget for attaching and preparing the Page session. */
  sessionTimeoutMs?: number;
  /** Only operations using the host-authorized CDP channel may opt in. */
  allowSingleTab?: boolean;
};

type PageTarget = {
  spaceId: number;
  targetId: string;
};

type GateOwnership = SpaceScope & {
  active: boolean;
};

/**
 * Serializes native operations that rely on Elo's process-wide selected
 * task space. The queue covers the entire async operation, so another caller
 * cannot change the selected space while a request is still in flight.
 */
export class NativeOperationGate {
  readonly #services: NativeGateServices;
  readonly #ownership = new AsyncLocalStorage<GateOwnership>();
  #tail: Promise<void> = Promise.resolve();
  #queued = 0;

  /**
   * The first lease switches async context tracking on, which costs more
   * than a lease does. Let an idle moment pay for it instead.
   */
  ready(): void {
    this.#ownership.run({ spaceId: -1, active: false }, () => {});
  }

  /** True while no operation holds or waits for the selected space. */
  get idle(): boolean {
    return this.#queued === 0;
  }

  constructor(services: NativeGateServices) {
    if (!services || typeof services.selectSpace !== "function") {
      throw new TypeError("NativeOperationGate requires selectSpace");
    }
    if (typeof services.ensureSession !== "function") {
      throw new TypeError("NativeOperationGate requires ensureSession");
    }
    this.#services = services;
  }

  withSpace<T>(
    spaceId: number,
    operation: (scope: SpaceScope) => T | Promise<T>,
  ): Promise<T> {
    return this.#run(spaceId, operation);
  }

  #run<T>(
    spaceId: number,
    operation: (scope: SpaceScope, observedAt?: number) => T | Promise<T>,
    targetId?: string,
    reuse = false,
  ): Promise<T> {
    assertSpaceId(spaceId);
    if (typeof operation !== "function") {
      throw new TypeError("withSpace requires an operation function");
    }

    const ownership = this.#ownership.getStore();
    if (ownership?.active) {
      if (ownership.spaceId !== spaceId) {
        return Promise.reject(
          new Error(
            `cannot select space ${spaceId} while space ${ownership.spaceId} is active`,
          ),
        );
      }
      // Re-entry deliberately bypasses the FIFO because the outer operation
      // owns the lease. Nested callers must await same-space work in order;
      // Promise.all here would issue concurrent native requests by design.
      return Promise.resolve().then(() => operation({ spaceId }));
    }

    const run = async () => {
      const selected = await this.#services.selectSpace(spaceId, targetId, reuse);
      const observedAt =
        selected === observedActive || selected === recentActive
          ? performance.now() : undefined;
      const acquired: GateOwnership = { spaceId, active: true };
      return this.#ownership.run(acquired, async () => {
        try {
          return await operation({ spaceId }, observedAt);
        } catch (error) {
          if (selected === observedActive || selected === recentActive) forgetForeground();
          throw error;
        } finally {
          // AsyncLocalStorage also flows into detached child tasks. Mark this
          // lease inactive when its awaited operation ends so late work queues
          // normally instead of bypassing a released gate.
          acquired.active = false;
        }
      });
    };
    ++this.#queued;
    const result = this.#tail.then(run).finally(() => {
      --this.#queued;
    });
    // The queue is intentionally unbounded and covers long waits: changing the
    // selected space during any in-flight native operation would misroute it.
    // A failure rejects its caller without poisoning later FIFO entries.
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  withPage<T>(
    page: PageTarget,
    operation: (context: PageExecutionContext) => T | Promise<T>,
    options: WithPageOptions = {},
  ): Promise<T> {
    if (!page || typeof page !== "object") {
      throw new TypeError("withPage requires a page target");
    }
    assertSpaceId(page.spaceId);
    if (typeof page.targetId !== "string" || page.targetId.length === 0) {
      throw new TypeError("withPage requires a non-empty targetId");
    }
    if (typeof operation !== "function") {
      throw new TypeError("withPage requires an operation function");
    }

    return this.#run(
      page.spaceId,
      async (_, observedAt) => {
        const before = options.allowSingleTab && observedAt !== undefined
          ? foregroundState(page.targetId) : undefined;
        const sessionId = await this.#services.ensureSession(
          page.targetId,
          options.sessionTimeoutMs,
        );
        const current = before && foregroundState(page.targetId);
        return operation({
          spaceId: page.spaceId,
          targetId: page.targetId,
          sessionId,
          // Session setup or reattachment can be slow. In that case the
          // operation asks the host again before activating the target.
          ...(observedAt !== undefined && performance.now() - observedAt < 1 &&
              (!before || (current?.epoch === before.epoch && current.document === before.document))
            ? { activeTargetVerified: true }
            : {}),
        });
      },
      page.targetId,
      options.allowSingleTab === true,
    );
  }
}

function assertSpaceId(spaceId: number): void {
  if (!Number.isInteger(spaceId) || spaceId < 0) {
    throw new TypeError("spaceId must be a non-negative integer");
  }
}

// Hints are confined to the initial target of a freshly created agent space
// with working target discovery. A native switch, a popup or handoff
// invalidates the observation. CDP authorization stays with the host.
// One host confirmation of the foreground tab covers the burst of calls a
// script makes next; a person cannot change tabs inside it unnoticed for long.
const FOREGROUND_TRUST_MS = 250;
const FOREGROUND_TRUST_USES = 256;
let tracked: { host: unknown; spaceId: number; targetId: string } | undefined;
let lastPage:
  | { host: unknown; spaceId: number; targetId: string; at: number;
      single?: { epoch: number; document: object; remaining: number } }
  | undefined;
// A fresh tab was attached and recorded while the gate held its space.
// The next page operation can take the same short path as a repeat call.
// This is only a hint: the foreground tab must still be checked live.
export function noteCreatedTab(
  spaceId: number,
  targetId: string,
  discovered = false,
): void {
  const host = browserElo();
  tracked = discovered ? { host, spaceId, targetId } : undefined;
  lastPage = { host, spaceId, targetId, at: performance.now() };
}

// A space this process has just created is selected and its one tab read in
// the same breath as the create reply, and the tab's session is requested
// the moment the tab is known. The host answers its calls in order, so the
// tab list can only describe the space selected right before it. Whatever
// the caller does between the create reply and its first page command then
// runs while the browser is already attaching.
type Launch = {
  host: unknown;
  spaceId: number;
  selected: Promise<unknown>;
  tabs: Promise<any>;
  taken: boolean;
  targetId?: string;
  sessionId?: string;
  label?: string;
  failed?: boolean;
  departure?: { go(sessionId: string): void; stay(): void };
};
let launch: Launch | undefined;

export function launchCreatedSpace(spaceId: number): void {
  launch = undefined;
  if (!defaultGate.idle) return;
  let host: any;
  try {
    host = browserElo();
  } catch {
    return;
  }
  if (typeof host?.useTaskSpace !== "function" || typeof host.listTabs !== "function") return;
  const selected = invokeElo("withSpace", () => host.useTaskSpace(spaceId));
  const tabs = invokeElo("task.listTabs", () => host.listTabs());
  void selected.catch(() => {});
  const mine: Launch = (launch = { host, spaceId, selected, tabs, taken: false });
  const ground = () => {
    mine.failed = true;
    mine.departure?.stay();
    mine.departure = undefined;
  };
  tabs.then((reply) => {
    const list = reply?.tabs;
    const targetId = Array.isArray(list) && list.length === 1 ? list[0]?.targetId : undefined;
    // Another selection since then means another owner of the channel.
    if (launch !== mine || typeof targetId !== "string" || !targetId) return ground();
    mine.targetId = targetId;
    sessionOnWire(targetId, 2_000).then((sessionId) => {
      mine.sessionId = sessionId;
      const waiting = mine.departure;
      mine.departure = undefined;
      if (launch === mine) waiting?.go(sessionId);
      else waiting?.stay();
    }, ground);
  }, ground);
}

/** The tab list read at launch, for the one lease that selected through it. */
export function launchedTabs(spaceId: number): Promise<any> | undefined {
  const mine = launch;
  if (!mine?.taken || mine.spaceId !== spaceId || mine.host !== browserElo()) return;
  return mine.tabs;
}

/** Name the page of the launched tab. Until then nothing may depart on it. */
export function nameLaunchedPage(spaceId: number, targetId: string, label: string): void {
  if (launch?.taken && launch.spaceId === spaceId && launch.targetId === targetId)
    launch.label = label;
}

export const STAYED = Symbol("no departure");

/**
 * Send the first command of the launched page the moment its session is on
 * the wire. Only the first caller gets this, and only while the launch still
 * owns the selected space; anyone else is told to take the ordinary route.
 * A promise that rejects with STAYED means that nothing was sent.
 */
export function departOnLaunch<T>(
  spaceId: number,
  label: string,
  send: (sessionId: string, targetId: string) => T,
): Promise<T> | undefined {
  const mine = launch;
  const targetId = mine?.targetId;
  if (!mine?.taken || mine.failed || mine.spaceId !== spaceId || mine.label !== label ||
      !targetId || mine.departure || mine.host !== browserElo()) return;
  mine.label = undefined;
  return new Promise<T>((resolve, reject) => {
    const go = (sessionId: string) => {
      try {
        resolve(send(sessionId, targetId));
      } catch (error) {
        reject(error);
      }
    };
    if (mine.sessionId) go(mine.sessionId);
    else mine.departure = { go, stay: () => reject(STAYED) };
  });
}

/** The lease that set a launched space up is over, and the launch with it. */
export function endLaunch(spaceId: number): void {
  const mine = launch;
  if (!mine?.taken || mine.spaceId !== spaceId) return;
  launch = undefined;
  mine.departure?.stay();
  mine.departure = undefined;
}

const defaultGate = new NativeOperationGate({
  async selectSpace(spaceId, targetId, reuse) {
    const elo = browserElo();
    if (typeof elo.useTaskSpace !== "function") {
      throw new Error("withSpace requires elo.useTaskSpace");
    }
    const started = launch;
    if (started && !started.taken && !targetId && started.host === elo &&
        started.spaceId === spaceId) {
      lastPage = undefined;
      tracked = undefined;
      started.taken = true;
      await started.selected;
      return;
    }
    // Any other selection ends the launch. A command still waiting to
    // depart learns that it has to go the ordinary way.
    if (started && !started.taken) {
      launch = undefined;
    } else if (started && (started.spaceId !== spaceId || targetId)) {
      launch = undefined;
      started.departure?.stay();
      started.departure = undefined;
    }
    const recent = lastPage;
    lastPage = undefined;
    if (
      targetId &&
      recent &&
      recent.host === elo &&
      recent.spaceId === spaceId &&
      recent.targetId === targetId &&
      performance.now() - recent.at < 1000 &&
      typeof elo.listTabs === "function"
    ) {
      // Never extend a hint by using it. Expire after one short burst,
      // and recheck on a target event, navigation or session transition.
      const current = reuse && tracked?.host === elo && tracked.spaceId === spaceId &&
        tracked.targetId === targetId ? foregroundState(targetId) : undefined;
      const hint = recent.single;
      // The tab stays the same one across its own navigations: only a
      // target event, a host call or the passing of time ends the trust.
      if (current && hint && hint.remaining > 0 &&
          current.epoch === hint.epoch &&
          performance.now() - recent.at < FOREGROUND_TRUST_MS) {
        --hint.remaining;
        lastPage = recent;
        return recentActive;
      }
      const result = await invokeElo("withSpace", () => elo.listTabs());
      if (
        Array.isArray(result?.tabs) &&
        result.tabs.some(
          (tab) => tab.active === true && tab.targetId === targetId,
        )
      ) {
        // The host just confirmed this exact foreground target. Renew
        // the short interval from that observation. A pause, a switch
        // or a failed live check still takes the full selection path.
        const after = current && foregroundState(targetId);
        const single = result.tabs.length === 1 && current && after &&
            after.epoch === current.epoch && current.document === after.document
          ? { ...after, remaining: FOREGROUND_TRUST_USES } : undefined;
        lastPage = { ...recent, at: performance.now(), single };
        return observedActive;
      }
    }
    tracked = undefined;
    await invokeElo("withSpace", () => elo.useTaskSpace(spaceId));
    if (targetId)
      lastPage = { host: elo, spaceId, targetId, at: performance.now() };
  },
  ensureSession,
});

export function readyGate(): void {
  defaultGate.ready();
}

export function withSpace<T>(
  spaceId: number,
  operation: (scope: SpaceScope) => T | Promise<T>,
): Promise<T> {
  return defaultGate.withSpace(spaceId, operation);
}

export function withPage<T>(
  page: PageTarget,
  operation: (context: PageExecutionContext) => T | Promise<T>,
  options: WithPageOptions = {},
): Promise<T> {
  return defaultGate.withPage(page, operation, options);
}
