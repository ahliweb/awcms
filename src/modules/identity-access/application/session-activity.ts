/**
 * Which requests count as ACTIVITY for the inactivity timeout (#1642, security
 * audit follow-up).
 *
 * An idle bound that every automatic request resets is no bound: a page left
 * open with a progress stream or a polling widget kept its session alive
 * forever. Liveness is still checked on those requests — they are refused once
 * the session is idle — but they do not slide `last_seen_at`.
 *
 * Two sources mark a request as background:
 * - a request carrying `x-awcms-background: 1` (set by the admin polling
 *   clients), marked once in `src/middleware.ts`;
 * - every SSE tick (`tenant-route.ts`, `progress-sse-route.ts`).
 *
 * Carried in an AsyncLocalStorage rather than threaded through the guard chain:
 * the decision belongs to the REQUEST, and the session read is four calls
 * below every route. `resolveActiveSession` also accepts an explicit option.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const BACKGROUND_REQUEST_HEADER = "x-awcms-background";

const activity = new AsyncLocalStorage<{ countsAsActivity: false }>();

/** Runs `fn` so that session reads inside it do not stamp activity. */
export function withoutSessionActivity<T>(fn: () => T): T {
  return activity.run({ countsAsActivity: false }, fn);
}

/** False inside `withoutSessionActivity`, true everywhere else. */
export function currentRequestCountsAsActivity(): boolean {
  return activity.getStore()?.countsAsActivity !== false;
}

export function isBackgroundRequest(request: Request): boolean {
  return request.headers.get(BACKGROUND_REQUEST_HEADER) === "1";
}
