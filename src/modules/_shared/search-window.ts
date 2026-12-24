/**
 * The time window and the time budget of a free-text search over an append-only
 * log (Issue #1966).
 *
 * An `ILIKE '%…%'` over `awcms_audit_events` or `awcms_domain_events` cannot use
 * an index (the text operators are not LEAKPROOF, so under the tenant row-level
 * security policy the planner may not push them into an index condition: the same
 * mechanism as the site-search finding). Its cost is therefore the number of rows
 * it must READ, which grows with the age of the tenant: a `q` that matches nothing
 * reads the whole history of the tenant. This file bounds that reading in two ways
 * that need no new index:
 *
 * 1. THE WINDOW. A search must carry a lower time bound, and the query then reads
 *    only the rows inside it (the time column IS indexed: the keyset index of the
 *    audit log, the `(tenant_id, recorded_at)` index of the outbox).
 *    - The JSON API REFUSES a `q` without `from` (400), so a client learns the cost
 *      model instead of receiving a silently shortened result.
 *    - A screen has no date inputs; it searches the last
 *      {@link SEARCH_DEFAULT_WINDOW_DAYS} days and SAYS SO next to the search box.
 * 2. THE BUDGET. The search statement runs under a `statement_timeout` of
 *    {@link SEARCH_STATEMENT_TIMEOUT_MS}, tighter than the connection default, so a
 *    wide window on a very large tenant cannot hold a pooled connection for the
 *    full default timeout.
 *
 * A list WITHOUT `q` is untouched: it is an index scan that stops after one page.
 */
import { parseRealInstant } from "./calendar-date";

/** Statement budget of a search query, in milliseconds. */
export const SEARCH_STATEMENT_TIMEOUT_MS = 3000;

/** How far back a screen's search reaches when the screen has no date input. */
export const SEARCH_DEFAULT_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;

/** A full ISO 8601 date, or date-time WITH a zone: never a local time. */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export type SearchTimeRange = { from: Date | null; to: Date | null };

export type SearchTimeRangeFailure =
  "invalid_from" | "invalid_to" | "from_after_to" | "from_required";

export type SearchTimeRangeResult =
  | { ok: true; range: SearchTimeRange }
  | { ok: false; reason: SearchTimeRangeFailure };

function parseInstant(raw: string | null): Date | null | undefined {
  if (raw === null) return null;

  const text = raw.trim();

  if (text === "") return null;
  if (!ISO_INSTANT.test(text)) return undefined;

  const instant = parseRealInstant(text);

  return Number.isNaN(instant.getTime()) ? undefined : instant;
}

/**
 * Validates the raw `from` / `to` of an API request. `from` is the inclusive lower
 * bound, `to` the inclusive upper bound; both are ISO 8601 (a date, or a date-time
 * with a zone). `searching` is true when the request carries a `q`: then `from` is
 * REQUIRED.
 */
export function parseSearchTimeRange(
  fromRaw: string | null | undefined,
  toRaw: string | null | undefined,
  searching: boolean
): SearchTimeRangeResult {
  const from = parseInstant(fromRaw ?? null);
  const to = parseInstant(toRaw ?? null);

  if (from === undefined) return { ok: false, reason: "invalid_from" };
  if (to === undefined) return { ok: false, reason: "invalid_to" };
  if (searching && from === null) return { ok: false, reason: "from_required" };
  if (from !== null && to !== null && from.getTime() > to.getTime()) {
    return { ok: false, reason: "from_after_to" };
  }

  return { ok: true, range: { from, to } };
}

/** The wording of a 400 for a rejected range (kept next to the parser so the routes cannot drift). */
export function searchTimeRangeMessage(reason: SearchTimeRangeFailure): string {
  switch (reason) {
    case "invalid_from":
      return "from must be an ISO 8601 date, or a date-time with a time zone.";
    case "invalid_to":
      return "to must be an ISO 8601 date, or a date-time with a time zone.";
    case "from_after_to":
      return "from must not be after to.";
    case "from_required":
      return "from is required when q is given: a search reads every row in its time range, so state where it starts.";
  }
}

/** The start of the window a screen searches when it has no date input. */
export function defaultSearchWindowStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - SEARCH_DEFAULT_WINDOW_DAYS * DAY_MS);
}

/**
 * Thrown by a list function that was asked to search without a lower time bound.
 * A caller bug, not a client error: the routes and screens always supply one.
 */
export class SearchWindowRequiredError extends Error {
  constructor() {
    super(
      "A text search needs a lower time bound (createdFrom / recordedFrom); an unbounded search reads the whole history of the tenant."
    );
    this.name = "SearchWindowRequiredError";
  }
}

/** Refuses an unbounded search at the data layer, whatever the caller forgot. */
export function assertSearchWindow(
  searching: boolean,
  lowerBound: Date | null | undefined
): void {
  if (searching && (lowerBound === null || lowerBound === undefined)) {
    throw new SearchWindowRequiredError();
  }
}

/**
 * Runs `run` with `statement_timeout` set to {@link SEARCH_STATEMENT_TIMEOUT_MS}
 * for this transaction, then puts the previous value back, so the rest of the
 * request (an authorization record, a decision log) keeps the connection default.
 * On a timeout the transaction aborts and the error propagates; the old value is
 * not restored because nothing runs in the transaction afterwards.
 *
 * Two extra statements, only for a search: one reads the current value and sets the
 * budget, one restores it.
 */
export async function withSearchStatementTimeout<T>(
  tx: Bun.SQL,
  run: () => Promise<T>
): Promise<T> {
  const [row] = (await tx`
    WITH previous AS (SELECT current_setting('statement_timeout') AS value)
    SELECT previous.value AS value,
           set_config('statement_timeout', ${String(SEARCH_STATEMENT_TIMEOUT_MS)}, true) AS applied
    FROM previous
  `) as { value: string }[];

  const result = await run();

  await tx`SELECT set_config('statement_timeout', ${row?.value ?? "0"}, true)`;

  return result;
}
