/**
 * Date range of the procurement reconciliation scan (Issue #1989).
 *
 * The reconciliation used to read every finalised/reversed document of the
 * tenant on every call. It is now bounded by the document's finalisation
 * timestamp: an explicit `from`/`to` (calendar dates, UTC, both inclusive), or
 * the last `DEFAULT_RECONCILIATION_DAYS` days when none is given, never wider
 * than `MAX_RECONCILIATION_DAYS`. A single-document lookup (`documentId`)
 * without a range stays unbounded by date.
 *
 * Pure: no database, no clock of its own (the caller passes `now`).
 */
export const DEFAULT_RECONCILIATION_DAYS = 31;
export const MAX_RECONCILIATION_DAYS = 92;

const DAY_MS = 86_400_000;

export type ReconciliationRange = {
  /** Inclusive first day, YYYY-MM-DD (UTC). */
  from: string;
  /** Inclusive last day, YYYY-MM-DD (UTC). */
  to: string;
  /** `from` at 00:00:00Z — the sargable lower bound (`>=`). */
  fromTimestamp: string;
  /** The day after `to` at 00:00:00Z — the sargable upper bound (`<`). */
  toExclusiveTimestamp: string;
};

export type ReconciliationScope = {
  documentId: string | null;
  /** `null` only for a single-document lookup without a range. */
  range: ReconciliationRange | null;
};

export type ReconciliationScopeResult =
  | { ok: true; scope: ReconciliationScope }
  | { ok: false; field: "from" | "to"; message: string };

function dayNumber(date: string): number {
  return Math.floor(new Date(`${date}T00:00:00Z`).getTime() / DAY_MS);
}

function dayString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function buildRange(from: string, to: string): ReconciliationRange {
  return {
    from,
    to,
    fromTimestamp: `${from}T00:00:00.000Z`,
    toExclusiveTimestamp: `${dayString(dayNumber(to) + 1)}T00:00:00.000Z`
  };
}

/**
 * Resolves the query into a scope, or names the offending field. `from`/`to`
 * must already be valid `YYYY-MM-DD` calendar dates (see `readDateRange`).
 *
 *   * neither given, no `documentId` -> the last 31 days up to today;
 *   * only `from`                    -> `from` .. today;
 *   * only `to`                      -> 30 days before `to` .. `to`;
 *   * `documentId` without a range   -> no date bound at all;
 *   * `from` after `to`, or a span over 92 days -> rejected.
 */
export function resolveReconciliationScope(
  input: { documentId: string | null; from: string | null; to: string | null },
  now: Date
): ReconciliationScopeResult {
  const { documentId, from, to } = input;

  if (documentId !== null && from === null && to === null) {
    return { ok: true, scope: { documentId, range: null } };
  }

  const today = dayNumber(now.toISOString().slice(0, 10));
  const toDay = to === null ? today : dayNumber(to);
  const fromDay =
    from === null ? toDay - (DEFAULT_RECONCILIATION_DAYS - 1) : dayNumber(from);

  if (fromDay > toDay) {
    return {
      ok: false,
      field: "from",
      message: "must not be after to."
    };
  }

  if (toDay - fromDay + 1 > MAX_RECONCILIATION_DAYS) {
    return {
      ok: false,
      field: "to",
      message: `the range must not span more than ${MAX_RECONCILIATION_DAYS} days.`
    };
  }

  return {
    ok: true,
    scope: {
      documentId,
      range: buildRange(dayString(fromDay), dayString(toDay))
    }
  };
}
