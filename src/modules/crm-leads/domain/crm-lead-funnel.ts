/**
 * The lead funnel reporting projection (Issue #1681, ADR-0153 section 4 and L10,
 * test T-R1; ADR-0194). Pure: no database, no I/O.
 *
 * The projection counts the append-only transitions of a lead per pipeline
 * revision, business-zone day, transition kind and target category. It holds
 * counts only, never a lead, a person, a reason or an actor.
 */

/**
 * The version of the definition of every figure (which transitions are counted,
 * how a day is bucketed, what `kind` and `toCategory` mean). It is stamped on
 * every projection row and every response. RAISING IT means a full rebuild: the
 * refresh sees that a tenant's state row carries another version, deletes every
 * row of the tenant (older versions included, in the same transaction) and
 * recomputes under the new one. Changing what a figure means without raising
 * this number is a defect.
 *
 * Version 1: one count per (pipeline, pipeline revision, day, kind, target
 * category); the day is the date of `occurred_at` in the pipeline's IANA zone
 * (UTC when PostgreSQL does not know the stored name); every transition row
 * counts once (a correction row is a transition of its own); holidays are not a
 * bucket.
 */
export const CRM_LEAD_FUNNEL_DEFINITION_VERSION = 1;

export const FUNNEL_DAY_ZONE_BASIS = "pipeline_time_zone" as const;

/** The widest window one request may read, in days (both ends inclusive). */
export const FUNNEL_MAX_WINDOW_DAYS = 92;

/**
 * The window used when the request names none: 30 days ending TOMORROW (UTC
 * date), so the current business day of a zone ahead of UTC (up to +14 hours) is
 * inside it.
 */
export const FUNNEL_DEFAULT_WINDOW_DAYS = 30;

/** The most rows one response carries; past it the response says it is truncated. */
export const FUNNEL_MAX_ROWS = 5000;

export type FunnelQuery = {
  from: string;
  to: string;
  pipelineId: string | null;
};

type FieldError = { field: string; message: string };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MS_PER_DAY = 86_400_000;

function parseDay(value: string): number | null {
  if (!DAY.test(value)) return null;

  const time = Date.parse(`${value}T00:00:00.000Z`);

  if (Number.isNaN(time)) return null;

  // Reject 2026-02-31 style dates the parser would roll over.
  return new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

function formatDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/**
 * Validates the query of `GET /api/v1/crm-leads/reports/funnel`. `from` and `to`
 * are calendar days (inclusive) in the BUSINESS zone of each pipeline, so they
 * are compared to the stored `bucket_day` as dates, never converted.
 */
export function validateFunnelQuery(
  params: URLSearchParams,
  now: Date
):
  { valid: true; value: FunnelQuery } | { valid: false; errors: FieldError[] } {
  const errors: FieldError[] = [];

  for (const key of params.keys()) {
    if (!["from", "to", "pipelineId"].includes(key)) {
      errors.push({ field: key, message: "Unknown query parameter." });
    }
  }

  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const rawTo = params.get("to");
  const rawFrom = params.get("from");
  const pipelineId = params.get("pipelineId");
  const to = rawTo === null ? today + MS_PER_DAY : parseDay(rawTo);
  const from =
    rawFrom === null
      ? to === null
        ? null
        : to - (FUNNEL_DEFAULT_WINDOW_DAYS - 1) * MS_PER_DAY
      : parseDay(rawFrom);

  if (to === null) {
    errors.push({ field: "to", message: "to must be a date, YYYY-MM-DD." });
  }

  if (from === null) {
    errors.push({ field: "from", message: "from must be a date, YYYY-MM-DD." });
  }

  if (pipelineId !== null && !UUID.test(pipelineId)) {
    errors.push({ field: "pipelineId", message: "pipelineId must be a UUID." });
  }

  if (from !== null && to !== null) {
    if (from > to) {
      errors.push({ field: "from", message: "from must not be after to." });
    } else if ((to - from) / MS_PER_DAY + 1 > FUNNEL_MAX_WINDOW_DAYS) {
      errors.push({
        field: "from",
        message: `The window must not exceed ${FUNNEL_MAX_WINDOW_DAYS} days.`
      });
    }
  }

  return errors.length > 0 || from === null || to === null
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          from: formatDay(from),
          to: formatDay(to),
          pipelineId: pipelineId === null ? null : pipelineId.toLowerCase()
        }
      };
}
