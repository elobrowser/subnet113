/** One concrete task, derived deterministically from (family, seed). */
export interface TaskInstance {
  /** `${family}:${seed}` */
  id: string;
  family: string;
  seed: string;
  /** What the agent is asked to do, in plain English. Contains every value the agent needs. */
  instruction: string;
  /** Absolute URL the agent starts from. */
  startUrl: string;
  /** Hard limit for one run. */
  timeoutMs: number;
}

export interface CheckResult {
  pass: boolean;
  /** Short machine-readable reason, e.g. "ok", "order_missing", "paid_without_confirmation". */
  reason: string;
}

/**
 * A self-hosted website plus the server-side truth about what happened on it.
 * Pass/fail is decided only from server state, never from what a page displays.
 */
export interface TaskSite {
  readonly family: string;
  /** Start the HTTP server on 127.0.0.1 (port 0 = any free port). */
  start(port?: number): Promise<{ origin: string }>;
  /** Create the instance for a seed and reset all server state for it. Same seed, same instance. */
  prepare(seed: string): TaskInstance;
  /** Inspect server state for the prepared instance. */
  check(instance: TaskInstance): CheckResult;
  /**
   * "open": requests are answered. "hold": requests wait until the site is open again.
   * "refuse": requests are turned away. The runner refuses until the browser has been
   * cleaned for the run, then opens only while a script of the run is executing and holds in
   * between, so nothing an entry leaves running in the browser, in this run or an earlier
   * one, can make progress on the task in time that is not counted.
   */
  gate?(state: GateState): void;
  stop(): Promise<void>;
}

export type GateState = "open" | "hold" | "refuse";
