/**
 * The operator-visible state of a provider authorisation's token (ADR-0174
 * section 4, slice S4, Issue #1473): how long it has left and whether that is
 * cause for concern. Pure, so the screen, the metrics probe and their tests
 * share ONE vocabulary and one pair of thresholds.
 *
 * ## Two thresholds, both from the ADR
 *
 * - **14 days** is the refresh WINDOW of a long-lived token (about 60 days):
 *   the job starts refreshing when that much is left. It is also the edge of
 *   the `within_14d` bucket, the population the job is working on.
 * - **7 days** is the VISIBLE WARNING: a long-lived token still unrenewed with
 *   a week left means the refresh is failing or not running, so a person must
 *   authorise again before it ends.
 *
 * Both are the ADR's initial, long-lived values. A short-lived provider (about
 * an hour for the Google family, about a day for TikTok) is always inside both
 * windows by design: its connector declares its own thresholds in its own
 * change; until one does, this status is only meaningful for the long-lived
 * providers, which is every connector that exists today.
 *
 * ## The status is what the grant says, never a verdict on the provider
 *
 * It reads the grant's `grant_state` and `expires_at`, the two columns the
 * database clock and the transition guard control. It says nothing about
 * whether the last refresh succeeded: the failure COUNT is a separate fact
 * (`refresh_failure_count`) and the last failure CODE lives only in the audit
 * trail (an open decision of the module README).
 */

/** The visible warning of ADR-0174 section 4: this many days or fewer left. */
export const TOKEN_EXPIRY_WARNING_DAYS = 7;

/** The refresh window of a long-lived token (ADR-0174 section 4): the edge of the second bucket. */
export const TOKEN_EXPIRY_WINDOW_DAYS = 14;

export const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Where a live grant's expiry falls, closed and ordered. `expired` is a grant
 * the job ended (`grant_state = 'expired'`) or one whose instant has passed but
 * has not been swept yet; `no_expiry` is a token the provider says never
 * expires (a Facebook Page token).
 */
export const TOKEN_EXPIRY_BUCKETS = [
  "expired",
  "within_7d",
  "within_14d",
  "later",
  "no_expiry"
] as const;

export type TokenExpiryBucket = (typeof TOKEN_EXPIRY_BUCKETS)[number];

/**
 * The bucket of one grant, or `null` when it is not a live grant at all
 * (`pending`, `revoked` or `failed`: no token to watch). The rule the metrics
 * probe expresses in SQL (`probeTokenExpiryBuckets`); a database test holds the
 * two equal on both sides of each edge.
 */
export function tokenExpiryBucket(input: {
  grantState: string;
  expiresAt: Date | null;
  now: Date;
}): TokenExpiryBucket | null {
  if (input.grantState !== "active" && input.grantState !== "expired") {
    return null;
  }

  if (input.grantState === "expired") return "expired";

  if (input.expiresAt === null) return "no_expiry";

  const left = (input.expiresAt.getTime() - input.now.getTime()) / 1000;

  if (left <= 0) return "expired";
  if (left <= TOKEN_EXPIRY_WARNING_DAYS * SECONDS_PER_DAY) return "within_7d";
  if (left <= TOKEN_EXPIRY_WINDOW_DAYS * SECONDS_PER_DAY) return "within_14d";

  return "later";
}

export type TokenExpiryStatus =
  | { kind: "none" }
  | { kind: "no_expiry" }
  | { kind: "ok"; days: number }
  | { kind: "warning"; days: number }
  | { kind: "expired" };

/**
 * What the screen shows. `days` is the whole days left, rounded UP (a token
 * with 3 hours left has "1 day", never "0 days" while it still works), and is
 * at least 1 for every kind that carries it.
 */
export function tokenExpiryStatus(input: {
  grantState: string;
  expiresAt: Date | null;
  now: Date;
}): TokenExpiryStatus {
  const bucket = tokenExpiryBucket(input);

  if (bucket === null) return { kind: "none" };
  if (bucket === "expired") return { kind: "expired" };
  if (bucket === "no_expiry") return { kind: "no_expiry" };

  const days = Math.max(
    1,
    Math.ceil(
      (input.expiresAt!.getTime() - input.now.getTime()) /
        1000 /
        SECONDS_PER_DAY
    )
  );

  return bucket === "within_7d"
    ? { kind: "warning", days }
    : { kind: "ok", days };
}
