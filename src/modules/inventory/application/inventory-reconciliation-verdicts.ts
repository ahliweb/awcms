/**
 * Reading the STORED reconciliation verdicts (Issue #2098, ADR-0126).
 *
 * `awcms_inventory_reconciliation_verdicts` is written only by the scheduled
 * `inventory:balances:reconcile` job (through the SECURITY DEFINER functions of
 * `sql/950`); the runtime role this file runs as can only SELECT it. A verdict
 * is "as of the last run", never "now", so every row carries its own
 * `checkedAt` and an `ageSeconds` computed on the DATABASE clock (an app-server
 * clock skew must not make a proof look younger than it is).
 *
 * Absence is information, not a default: every stock location of the tenant is
 * listed, and one the job has never reached is `never_verified`, not
 * `consistent`. Nothing here hides a stale verdict; there is deliberately no
 * threshold that turns an old one into "unknown" — the age is the signal and the
 * caller decides how old is too old.
 *
 * Needs the same permission as the live reconciliation (`balances.reconcile`):
 * the drift examples name items and stored quantities.
 */
import { canonicalQuantity } from "./inventory-rows";

/** Locations returned per call; `truncated` says more exist. */
export const VERDICT_LIST_LIMIT = 200;

export type DriftExample = {
  itemType: string;
  itemRef: string;
  ledgerOnHand: string;
  ledgerMovementCount: number;
  balanceOnHand: string | null;
  balanceMovementCount: number | null;
};

export type LocationVerdictStatus = "never_verified" | "consistent" | "drift";

export type StoredLocationVerdict = {
  locationId: string;
  locationCode: string;
  status: LocationVerdictStatus;
  /** `null` for a location the job has never verified. */
  checkedAt: string | null;
  /** Seconds since `checkedAt` on the database clock; `null` when never verified. */
  ageSeconds: number | null;
  checkedKeys: number | null;
  /** Drifted keys found, capped at 500 (`driftTruncated`). */
  driftCount: number | null;
  driftTruncated: boolean | null;
  /** At most 25 examples; `driftCount` is the number, this is the sample. */
  driftExamples: DriftExample[];
  negativeUnderForbid: number | null;
  durationMs: number | null;
};

export type StoredVerdictSummary = {
  locationsTotal: number;
  locationsNeverVerified: number;
  locationsConsistent: number;
  locationsWithDrift: number;
  /** Age of the OLDEST stored verdict, in seconds; `null` when nothing is verified. */
  oldestAgeSeconds: number | null;
  /** `true` only when every location has a verdict AND none shows drift. */
  allVerifiedAndConsistent: boolean;
};

export type StoredVerdictReport = {
  summary: StoredVerdictSummary;
  locations: StoredLocationVerdict[];
  /** `true` when the tenant has more than {@link VERDICT_LIST_LIMIT} locations. */
  truncated: boolean;
};

type VerdictListRow = {
  location_id: string;
  code: string;
  checked_at: Date | string | null;
  age_seconds: string | number | null;
  checked_keys: number | null;
  drift_count: number | null;
  drift_truncated: boolean | null;
  drift_keys: unknown;
  negative_under_forbid: number | null;
  duration_ms: number | null;
};

type SummaryRow = {
  total: number;
  never_verified: number;
  consistent: number;
  with_drift: number;
  oldest_age_seconds: string | number | null;
};

function isoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function mapExamples(value: unknown): DriftExample[] {
  const parsed: unknown =
    typeof value === "string" ? (JSON.parse(value) as unknown) : value;

  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.map((entry) => {
    const item = entry as Record<string, unknown>;

    return {
      itemType: String(item.itemType),
      itemRef: String(item.itemRef),
      ledgerOnHand: canonicalQuantity(String(item.ledgerOnHand)),
      ledgerMovementCount: Number(item.ledgerMovementCount),
      balanceOnHand:
        item.balanceOnHand === null || item.balanceOnHand === undefined
          ? null
          : canonicalQuantity(String(item.balanceOnHand)),
      balanceMovementCount:
        item.balanceMovementCount === null ||
        item.balanceMovementCount === undefined
          ? null
          : Number(item.balanceMovementCount)
    };
  });
}

function mapVerdict(row: VerdictListRow): StoredLocationVerdict {
  const verified = row.checked_at !== null;

  return {
    locationId: row.location_id,
    locationCode: row.code,
    status: !verified
      ? "never_verified"
      : (row.drift_count ?? 0) === 0
        ? "consistent"
        : "drift",
    checkedAt: verified ? isoString(row.checked_at!) : null,
    ageSeconds: row.age_seconds === null ? null : Number(row.age_seconds),
    checkedKeys: row.checked_keys,
    driftCount: row.drift_count,
    driftTruncated: row.drift_truncated,
    driftExamples: verified ? mapExamples(row.drift_keys) : [],
    negativeUnderForbid: row.negative_under_forbid,
    durationMs: row.duration_ms
  };
}

/**
 * Every stock location of the tenant with its stored verdict, stalest first
 * (never-verified, then oldest), so the places that most need a look lead the
 * list. The summary is computed over ALL locations, not just the page shown.
 */
export async function listStoredVerdicts(
  tx: Bun.SQL,
  tenantId: string
): Promise<StoredVerdictReport> {
  const summaryRows = (await tx`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE v.location_id IS NULL)::int AS never_verified,
           count(*) FILTER (WHERE v.location_id IS NOT NULL AND v.drift_count = 0)::int AS consistent,
           count(*) FILTER (WHERE v.drift_count > 0)::int AS with_drift,
           floor(extract(epoch FROM (clock_timestamp() - min(v.checked_at))))::bigint AS oldest_age_seconds
    FROM awcms_inventory_locations l
    LEFT JOIN awcms_inventory_reconciliation_verdicts v
      ON v.tenant_id = l.tenant_id AND v.location_id = l.id
    WHERE l.tenant_id = ${tenantId}
  `) as SummaryRow[];
  const summary = summaryRows[0] ?? {
    total: 0,
    never_verified: 0,
    consistent: 0,
    with_drift: 0,
    oldest_age_seconds: null
  };

  const rows = (await tx`
    SELECT l.id AS location_id, l.code, v.checked_at,
           floor(extract(epoch FROM (clock_timestamp() - v.checked_at)))::bigint AS age_seconds,
           v.checked_keys, v.drift_count, v.drift_truncated, v.drift_keys,
           v.negative_under_forbid, v.duration_ms
    FROM awcms_inventory_locations l
    LEFT JOIN awcms_inventory_reconciliation_verdicts v
      ON v.tenant_id = l.tenant_id AND v.location_id = l.id
    WHERE l.tenant_id = ${tenantId}
    ORDER BY v.checked_at ASC NULLS FIRST, l.code
    LIMIT ${VERDICT_LIST_LIMIT + 1}
  `) as VerdictListRow[];

  return {
    summary: {
      locationsTotal: summary.total,
      locationsNeverVerified: summary.never_verified,
      locationsConsistent: summary.consistent,
      locationsWithDrift: summary.with_drift,
      oldestAgeSeconds:
        summary.oldest_age_seconds === null
          ? null
          : Number(summary.oldest_age_seconds),
      allVerifiedAndConsistent:
        summary.total > 0 &&
        summary.never_verified === 0 &&
        summary.with_drift === 0
    },
    locations: rows.slice(0, VERDICT_LIST_LIMIT).map(mapVerdict),
    truncated: rows.length > VERDICT_LIST_LIMIT
  };
}
