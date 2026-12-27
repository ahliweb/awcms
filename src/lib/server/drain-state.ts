/**
 * The announcement that this process has started to drain, for responses that
 * would otherwise stay open until the hard timeout (server-sent event streams).
 *
 * On `globalThis` under a `Symbol.for` key for the reason
 * `response-pressure.ts` records: the entry that receives the signal and the
 * routes that hold the streams are TWO bundles, and a module-level variable
 * would exist once in each.
 */
type DrainState = { draining: boolean; listeners: Set<() => void> };

const KEY = Symbol.for("awcms.server.drainState");

function state(): DrainState {
  const holder = globalThis as typeof globalThis & { [KEY]?: DrainState };

  holder[KEY] ??= { draining: false, listeners: new Set() };

  return holder[KEY];
}

export function isDraining(): boolean {
  return state().draining;
}

/** Calls `listener` once, at once if the drain is already under way. */
export function onDrain(listener: () => void): () => void {
  const { draining, listeners } = state();

  if (draining) {
    listener();
    return () => {};
  }

  listeners.add(listener);

  return () => void listeners.delete(listener);
}

export function announceDrain(): void {
  const current = state();

  if (current.draining) return;

  current.draining = true;

  for (const listener of current.listeners) listener();

  current.listeners.clear();
}

export function resetDrainStateForTests(): void {
  state().draining = false;
  state().listeners.clear();
}
