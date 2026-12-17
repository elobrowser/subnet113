// Nearly every script begins by finding or creating a task space by name.
// The host is asked for its inventory the moment the SDK is loaded, so the
// answer is on its way while the script is still being compiled. It serves
// one lookup, and only a lookup that follows at once.
const EARLY_INVENTORY_MS = 50;

let early: { host: unknown; at: number; reply: Promise<unknown> } | undefined;

export function requestTaskSpacesEarly(): void {
  const host = (globalThis as any).elo;
  early = undefined;
  if (!host || typeof host.listTaskSpaces !== "function") return;
  try {
    const reply = Promise.resolve(host.listTaskSpaces());
    void reply.catch(() => {});
    early = { host, at: performance.now(), reply };
  } catch {
    // The ordinary request reports whatever is wrong with the host.
  }
}

/** The early answer, once, if it is still the freshest one could ask for. */
export function takeEarlyTaskSpaces(): Promise<unknown> | undefined {
  const taken = early;
  early = undefined;
  if (!taken || taken.host !== (globalThis as any).elo ||
      performance.now() - taken.at >= EARLY_INVENTORY_MS) return;
  return taken.reply;
}
