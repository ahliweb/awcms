/**
 * The one generic poller behind the topbar indicators (Issue #1782).
 *
 * `AdminLayout.astro` draws an `<a data-topbar-indicator data-count-path=...>`
 * for every indicator a module declared and this viewer is permitted to see
 * (`composeTopbarIndicators`). This script asks each one's `countPath` for a
 * single number and shows it as a badge. There is no per-module code here and
 * no product name; a module adds an indicator by declaring it.
 *
 * ## What it trusts, and what it does not
 *
 * - It trusts nothing in the page about what the viewer may know. The endpoint
 *   behind `countPath` authorizes its own caller; this script only displays
 *   what that endpoint chose to answer. A drawn icon is never a gate.
 * - It only ever calls the application's own API: the path is re-checked here
 *   against the same closed pattern the build gate uses, so even a tampered
 *   attribute cannot make it fetch another origin or another API surface.
 * - It reads exactly one value, `data.count`, a non-negative integer. Anything
 *   else is ignored and the badge keeps its last good number.
 * - 401, 403 and 404 mean "not for you (any more)": polling that indicator
 *   stops and its badge is cleared, instead of hammering a refusing endpoint.
 *
 * ## Politeness
 *
 * One request per indicator per minute, none while the tab is hidden, one
 * immediate refresh when it becomes visible again, never two in flight, and an
 * exponential back-off (capped at five minutes) after a failure.
 *
 * The pure helpers below carry these rules and are unit-tested
 * (`tests/admin-topbar-indicators.test.ts`); `initAdminTopbarIndicators` wires
 * them to the DOM.
 */

export const TOPBAR_INDICATOR_INTERVAL_MS = 60_000;
export const TOPBAR_INDICATOR_MAX_BACKOFF_MS = 300_000;

/** The largest count shown as a number; above it the badge reads `99+`. */
export const TOPBAR_INDICATOR_COUNT_CAP = 99;

/** Same closed pattern as `TOPBAR_INDICATOR_COUNT_PATH_PATTERN` (the build gate). */
const COUNT_PATH_PATTERN = /^\/api\/v1(?:\/[a-z0-9][a-z0-9_-]*)+$/;

/** Is this a path the poller may call? Same-origin API only, no query string. */
export function isCountPathAllowed(path: string | undefined): path is string {
  return typeof path === "string" && COUNT_PATH_PATTERN.test(path);
}

/** `data.count` of the standard envelope, or `null` when the body is not a clean count. */
export function parseIndicatorCount(body: unknown): number | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }

  const data = (body as { data?: unknown }).data;

  if (typeof data !== "object" || data === null) {
    return null;
  }

  const count = (data as { count?: unknown }).count;

  return typeof count === "number" &&
    Number.isInteger(count) &&
    count >= 0 &&
    count <= Number.MAX_SAFE_INTEGER
    ? count
    : null;
}

/** The badge text: nothing for zero, the number up to the cap, then `99+`. */
export function formatIndicatorCount(count: number): string {
  if (count <= 0) {
    return "";
  }

  return count > TOPBAR_INDICATOR_COUNT_CAP
    ? `${TOPBAR_INDICATOR_COUNT_CAP}+`
    : String(count);
}

/** The accessible name: the label alone at zero, `label: n` otherwise (full number, not the capped text). */
export function indicatorAccessibleName(label: string, count: number): string {
  return count > 0 ? `${label}: ${count}` : label;
}

/** Delay before the next poll: the base interval, doubled per consecutive failure, capped. */
export function nextPollDelay(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) {
    return TOPBAR_INDICATOR_INTERVAL_MS;
  }

  return Math.min(
    TOPBAR_INDICATOR_INTERVAL_MS * 2 ** consecutiveFailures,
    TOPBAR_INDICATOR_MAX_BACKOFF_MS
  );
}

/** Statuses that end polling for an indicator: not authenticated, not permitted, no such endpoint. */
export function isTerminalStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

type PollResult =
  { kind: "count"; count: number } | { kind: "stop" } | { kind: "retry" };

async function fetchCount(path: string): Promise<PollResult> {
  try {
    const response = await fetch(path, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });

    if (isTerminalStatus(response.status)) {
      return { kind: "stop" };
    }

    if (!response.ok) {
      return { kind: "retry" };
    }

    const count = parseIndicatorCount(await response.json());

    return count === null ? { kind: "retry" } : { kind: "count", count };
  } catch {
    return { kind: "retry" };
  }
}

function startPolling(indicator: HTMLAnchorElement): void {
  const path = indicator.dataset.countPath;

  if (!isCountPathAllowed(path)) {
    return;
  }

  const badge = indicator.querySelector<HTMLElement>(
    "[data-topbar-indicator-count]"
  );
  const label = indicator.dataset.label ?? "";
  let failures = 0;
  let inFlight = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const show = (count: number) => {
    const text = formatIndicatorCount(count);

    if (badge) {
      badge.textContent = text;
      badge.hidden = text === "";
    }

    indicator.setAttribute("aria-label", indicatorAccessibleName(label, count));
  };

  const schedule = () => {
    if (stopped) {
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(poll, nextPollDelay(failures));
  };

  async function poll(): Promise<void> {
    if (stopped || inFlight) {
      return;
    }

    // A hidden tab asks nothing; becoming visible refreshes straight away.
    if (document.hidden) {
      schedule();
      return;
    }

    inFlight = true;
    const result = await fetchCount(path as string);
    inFlight = false;

    if (result.kind === "stop") {
      stopped = true;
      clearTimeout(timer);
      show(0);
      return;
    }

    if (result.kind === "count") {
      failures = 0;
      show(result.count);
    } else {
      failures += 1;
    }

    schedule();
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !stopped) {
      clearTimeout(timer);
      void poll();
    }
  });

  void poll();
}

export function initAdminTopbarIndicators(root: Document = document): void {
  for (const indicator of Array.from(
    root.querySelectorAll<HTMLAnchorElement>("a[data-topbar-indicator]")
  )) {
    startPolling(indicator);
  }
}
