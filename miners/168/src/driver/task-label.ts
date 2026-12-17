// Display-only hint. Commands, cursor coordinates and caller-provided
// labels always go through. Only a confirmed automatic label can be reused.
type Label = { text: string; confirmed: boolean; at: number };
const labels = new WeakMap<object, Label>();
export function forgetTaskLabel(host: object) {
  labels.delete(host);
}

export async function showTaskLabel(
  host: object,
  text: string,
  automatic: boolean,
  send: () => Promise<unknown>,
) {
  const prior = labels.get(host);
  if (automatic && prior?.confirmed && prior.text === text &&
      performance.now() - prior.at < 125) return;
  forgetTaskLabel(host);
  const response = send();
  if (!automatic) {
    await response;
    return;
  }
  // Start tracking only once the host call has run its invalidation hook.
  // Never publish a late reply over a switch, handoff or newer label.
  const next = { text, confirmed: false, at: performance.now() };
  labels.set(host, next);
  try {
    await response;
    next.confirmed = true;
  } finally {
    if (!next.confirmed && labels.get(host) === next) labels.delete(host);
  }
}
