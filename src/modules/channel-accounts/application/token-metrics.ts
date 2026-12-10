/**
 * The outcome metrics of the social token ingress (ADR-0174 section 4, slice
 * S4, Issue #1473): what the exchange and refresh jobs did, how many live grants
 * sit in each days-to-expiry bucket, and how often two runs raced for a lease.
 * They go through the EXISTING metrics port (`recordCounter` / `recordGauge`),
 * so there is no second telemetry path and a deployment that registers no
 * adapter pays nothing.
 *
 * ## What may be a label, and what never is
 *
 * Every label value is drawn from a CLOSED, code-defined list:
 *
 * - `provider`: one of {@link SOCIAL_TOKEN_PROVIDERS} (the six providers whose
 *   tokens `awcms_social_token` manages), anything else collapses to `other`,
 *   so a value that came from a row can never mint a series;
 * - `outcome`: one of {@link TOKEN_REFRESH_OUTCOMES} or
 *   {@link TOKEN_EXCHANGE_OUTCOMES};
 * - `expiryBucket`: one of `TOKEN_EXPIRY_BUCKETS`.
 *
 * There is no tenant id, connection id, account id, external subject, scope,
 * token, authorisation code or failure code on any label. The failure CODE is
 * the audit row's (a connector-declared, closed vocabulary), never a metric
 * label: a per-code series would be a per-connector vocabulary the metric
 * registry cannot bound.
 *
 * ## The gauge is a per-run snapshot, not a fleet total
 *
 * The expiry bucket counts are read by the refresh job as the token role, per
 * tenant, and SUMMED in process before they are recorded (recording per tenant
 * would let the last tenant overwrite the gauge). A job that visits a subset of
 * tenants, or is not the one that was scraped, reports only what it saw: the
 * same honesty as `src/lib/observability/queue-health.ts`. Because the jobs are
 * short-lived cron processes and no adapter is registered by default, the job
 * also prints a fixed log line (`formatTokenHealthLine`).
 */
import {
  recordCounter,
  recordGauge
} from "../../../lib/observability/metrics-port";
import {
  SECONDS_PER_DAY,
  TOKEN_EXPIRY_BUCKETS,
  TOKEN_EXPIRY_WARNING_DAYS,
  TOKEN_EXPIRY_WINDOW_DAYS,
  type TokenExpiryBucket
} from "../domain/channel-token-status";
import { SOCIAL_TOKEN_PROVIDERS } from "./connection-directory";

/** What happened to one refresh candidate (or one provider's queue), closed. */
export const TOKEN_REFRESH_OUTCOMES = [
  "refreshed",
  "failed",
  "reauthorisation_required",
  /** Another holder took the lease first, before any provider call. */
  "lease_contended",
  /** The lease or the grant changed under the attempt: the swap was refused. The provider WAS called. */
  "lease_lost",
  /** The provider's breaker was open: its connections were left for the next run. */
  "circuit_open",
  /** An unexpected error (not a provider refusal). */
  "error"
] as const;

export type TokenRefreshOutcome = (typeof TOKEN_REFRESH_OUTCOMES)[number];

export const TOKEN_EXCHANGE_OUTCOMES = [
  /** A grant became `active`. */
  "activated",
  /** Per-Page connections were derived from a user grant (Facebook). */
  "derived",
  "failed",
  /** A claim a crashed run left behind was failed. */
  "orphan_failed",
  /** An unexpected error (not a provider refusal). */
  "error"
] as const;

export type TokenExchangeOutcome = (typeof TOKEN_EXCHANGE_OUTCOMES)[number];

/** The closed provider label: a provider outside the social set is `other`, never its own series. */
export function tokenProviderLabel(provider: string): string {
  return (SOCIAL_TOKEN_PROVIDERS as readonly string[]).includes(provider)
    ? provider
    : "other";
}

export function recordTokenRefreshOutcome(
  provider: string,
  outcome: TokenRefreshOutcome,
  count = 1
): void {
  if (count <= 0) return;

  recordCounter(
    "channel_token_refresh_total",
    { provider: tokenProviderLabel(provider), outcome },
    count
  );
}

export function recordTokenExchangeOutcome(
  provider: string,
  outcome: TokenExchangeOutcome,
  count = 1
): void {
  if (count <= 0) return;

  recordCounter(
    "channel_token_exchange_total",
    { provider: tokenProviderLabel(provider), outcome },
    count
  );
}

/** `provider` then bucket then count; a provider or bucket with nothing is simply absent. */
export type TokenExpiryCounts = Map<string, Map<TokenExpiryBucket, number>>;

/**
 * The live social grants of one tenant, counted by provider and days-to-expiry
 * bucket, in ONE statement over the rows the role may read (RLS and the column
 * grants of sql/479 apply). `pending`, `revoked` and `failed` grants hold no
 * token worth watching and are not counted.
 *
 * The CASE is the SQL form of `tokenExpiryBucket` (the same two thresholds, the
 * same order, the database clock); a database test holds the two equal on both
 * sides of each edge.
 */
export async function probeTokenExpiryBuckets(
  tx: Bun.SQL,
  tenantId: string,
  /** Tests only: the instant the buckets are measured at (the database clock when absent), so the exact edges can be probed. */
  at: Date | null = null
): Promise<TokenExpiryCounts> {
  const rows = (await tx`
    SELECT provider,
           CASE
             WHEN grant_state = 'expired' THEN 'expired'
             WHEN expires_at IS NULL THEN 'no_expiry'
             WHEN expires_at <= COALESCE(${at}::timestamptz, now()) THEN 'expired'
             WHEN expires_at <= COALESCE(${at}::timestamptz, now())
                  + make_interval(secs => ${TOKEN_EXPIRY_WARNING_DAYS * SECONDS_PER_DAY}::float8)
               THEN 'within_7d'
             WHEN expires_at <= COALESCE(${at}::timestamptz, now())
                  + make_interval(secs => ${TOKEN_EXPIRY_WINDOW_DAYS * SECONDS_PER_DAY}::float8)
               THEN 'within_14d'
             ELSE 'later'
           END AS bucket,
           count(*)::int AS connections
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId}
      AND grant_state IN ('active', 'expired')
      AND provider = ANY(${tx.array([...SOCIAL_TOKEN_PROVIDERS], "text")})
    GROUP BY 1, 2
  `) as { provider: string; bucket: TokenExpiryBucket; connections: number }[];
  const counts: TokenExpiryCounts = new Map();

  for (const row of rows) {
    // A bucket this code does not know would be a database/code drift: it is
    // dropped rather than recorded under a label nobody reviewed.
    if (!(TOKEN_EXPIRY_BUCKETS as readonly string[]).includes(row.bucket)) {
      continue;
    }

    addExpiryCount(counts, row.provider, row.bucket, row.connections);
  }

  return counts;
}

export function addExpiryCount(
  counts: TokenExpiryCounts,
  provider: string,
  bucket: TokenExpiryBucket,
  connections: number
): void {
  const label = tokenProviderLabel(provider);
  const byBucket = counts.get(label) ?? new Map<TokenExpiryBucket, number>();

  byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + connections);
  counts.set(label, byBucket);
}

export function mergeExpiryCounts(
  into: TokenExpiryCounts,
  from: TokenExpiryCounts
): void {
  for (const [provider, byBucket] of from) {
    for (const [bucket, connections] of byBucket) {
      addExpiryCount(into, provider, bucket, connections);
    }
  }
}

/**
 * Sets the gauge for EVERY provider and bucket, zeros included: a bucket that
 * emptied must read 0 rather than keep its last value (a gauge a tenant stopped
 * contributing to would otherwise stay stale). The series count is fixed:
 * {@link SOCIAL_TOKEN_PROVIDERS} (6) x buckets (5) = 30.
 */
export function recordTokenExpiryGauges(counts: TokenExpiryCounts): void {
  for (const provider of SOCIAL_TOKEN_PROVIDERS) {
    for (const bucket of TOKEN_EXPIRY_BUCKETS) {
      recordGauge(
        "channel_token_connections",
        counts.get(provider)?.get(bucket) ?? 0,
        { provider, expiryBucket: bucket }
      );
    }
  }
}

/**
 * A tenant whose expiry probe failed makes the whole snapshot UNKNOWN, not
 * zero. The gauge is then NOT set (a gauge of zeros would read "no grant is
 * expiring" while one tenant's grants were never looked at: fail-open), and this
 * closed, label-free counter says how many tenants were not probed, so the
 * blindness is itself visible to whoever watches the metrics.
 */
export function recordTokenExpiryProbeFailures(tenants: number): void {
  if (tenants <= 0) return;

  recordCounter("channel_token_expiry_probe_failures_total", {}, tenants);
}

/**
 * The fixed job-log line: only the non-empty cells, in code order, so an
 * operator without an adapter still sees the days-to-expiry picture of the run.
 * `expiry none` when no live social grant was seen; `expiry unknown (N tenants
 * not probed)` when any probe failed, because a partial count is not a picture
 * and "none" would be a false all-clear. Values are counts of closed labels:
 * nothing here can carry a token, an id or a tenant.
 */
export function formatTokenHealthLine(
  counts: TokenExpiryCounts,
  probeFailures = 0
): string {
  if (probeFailures > 0) {
    return `expiry unknown (${probeFailures} ${probeFailures === 1 ? "tenant" : "tenants"} not probed)`;
  }

  const cells: string[] = [];

  for (const provider of SOCIAL_TOKEN_PROVIDERS) {
    const byBucket = counts.get(provider);

    if (!byBucket) continue;

    const parts = TOKEN_EXPIRY_BUCKETS.filter(
      (bucket) => (byBucket.get(bucket) ?? 0) > 0
    ).map((bucket) => `${bucket}:${byBucket.get(bucket)}`);

    if (parts.length > 0) cells.push(`${provider}=${parts.join(",")}`);
  }

  return `expiry ${cells.length === 0 ? "none" : cells.join(" ")}`;
}
