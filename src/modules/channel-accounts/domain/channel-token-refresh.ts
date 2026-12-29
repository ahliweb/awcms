/**
 * The provider-neutral seam of the token-refresh job (ADR-0174 slice S3, owner
 * decision Q8 (a)): provider I/O lives in the connector
 * (`social_publishing/infrastructure`), the grants and the state machine stay
 * in `channel_accounts`. A connector implements {@link ChannelTokenRefresher};
 * the job leases a connection, calls `refresh` OUTSIDE any transaction
 * (ADR-0148 I10), then hands the result back to the state machine.
 *
 * What a refresher may return is deliberately narrow:
 *
 *   - `refreshed`: the new access token, optionally the provider's ROTATED
 *     refresh token (`null` = the stored one stays valid), the new expiry, and
 *     the scopes the provider says the new token carries (`null` = the provider
 *     did not say). Nothing else: not a refresh expiry (the transition guard of
 *     sql/479 keeps `refresh_expires_at` fixed for a live grant), not a scope
 *     the grant does not hold.
 *   - `failed`: a closed code, `permanent` when the provider says the grant is
 *     invalid or revoked (the grant ends and the person authorises again),
 *     `unknown` when the request may have reached the provider (a lost
 *     answer). Codes are the refresher's closed vocabulary
 *     (`^[A-Z][A-Z0-9_]{1,63}$`), never provider text: a provider answer can
 *     carry a token.
 *
 * ## The scope allow-list (audit L4)
 *
 * Shape-only validation of a scope name is not enough
 * (`channel-accounts-validation.ts`): every refresher declares the scopes its
 * connector may EVER hold, and the job enforces it on both sides of the call.
 * A grant already holding a scope outside the list is not extended
 * (`SCOPE_NOT_ALLOWED`); a refreshed token reporting scopes that differ from
 * the stored ones is discarded (`SCOPE_WIDENED` / `SCOPE_REDUCED`), because a
 * refresh must never be how a grant gains, or silently loses, authority.
 */
import type { ConnectionPurpose } from "./connection-purpose";

export type TokenRefreshInput = {
  tenantId: string;
  connectionId: string;
  provider: string;
  /** The provider subject the connection names (a Page id, a channel id), when it has one. */
  externalSubjectId: string | null;
  /** The access token being replaced, in memory for this call only. */
  accessToken: string;
  /** The refresh token to present, when the grant has one. */
  refreshToken: string | null;
  /** The scopes the grant holds (already inside the allow-list). */
  grantedScopes: readonly string[];
  /**
   * Aborted by the job when this call's deadline passes (issue #1825, audit
   * L-c of PR #1824). A refresher MUST hand it to whatever it awaits (the
   * `signal` of a `fetch`, a timer) and stop: the job discards a late answer
   * and, for a refresher that ROTATES the refresh token, makes a second call
   * with the SAME token, which must not run beside a first call still in
   * flight (the provider reads two uses of one rotating token as a reuse and
   * may revoke the whole grant). Abort is best effort: a request already on
   * the wire may still be answered, and the job never reads that answer.
   */
  signal: AbortSignal;
};

export type TokenRefreshResult =
  | {
      outcome: "refreshed";
      accessToken: string;
      /** A refresh token the provider ROTATED; `null` keeps the stored one. */
      refreshToken: string | null;
      /**
       * When the ROTATED refresh token ends; `null` = never, absent = not said
       * (the stored date stays). Ignored without a rotated token.
       */
      refreshExpiresAt?: Date | null;
      /** `null` = the new token does not expire (or the provider gave no expiry). */
      expiresAt: Date | null;
      /** The scopes the provider says the new token carries; `null` = not reported. */
      grantedScopes: readonly string[] | null;
    }
  | {
      outcome: "failed";
      code: string;
      /** The provider says this grant is invalid, expired beyond refresh or revoked. */
      permanent: boolean;
      /** The request may have reached the provider (a lost answer). */
      unknown: boolean;
    };

export interface ChannelTokenRefresher {
  readonly provider: string;
  /** The purpose whose connections it renews (ADR-0205). Absent: `publishing`. */
  readonly purpose?: ConnectionPurpose;
  /** The scopes this connector may ever hold: the per-provider allow-list (audit L4). Never empty. */
  readonly allowedScopes: readonly string[];
  /**
   * The closed vocabulary of failure codes this connector may ever return
   * (issue #1778, audit L3): each of the shape of {@link REFRESH_FAILURE_CODE},
   * none of {@link RESERVED_REFRESH_FAILURE_CODES} (the job's own), never
   * empty. A code outside the set is never written to the audit trail: the job
   * replaces it with `REFRESH_CODE_UNDECLARED`, so a connector that echoes
   * something shaped like a code (a token fragment is `[A-Z0-9_]` too) cannot
   * put it in a row.
   */
  readonly failureCodes: readonly string[];
  /**
   * Whether the provider ROTATES the refresh token on use, so a lost answer may
   * have killed the stored one: such a refresher is retried ONCE with the same
   * token on an unknown outcome and then ends the grant (ADR-0174 section 4).
   */
  readonly rotatesRefreshToken: boolean;
  /** Start refreshing this many seconds before expiry; absent = the job's window. */
  readonly windowSeconds?: number;
  /** Seconds between two attempts after a failure; absent = the job's retry interval. */
  readonly retrySeconds?: number;
  refresh(input: TokenRefreshInput): Promise<TokenRefreshResult>;
}

/** The shape every refresh failure code must have (the audit policy of sql/670 and sql/830 bounds it the same way). */
export const REFRESH_FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * The failure codes the JOB itself writes (never a refresher): a connector may
 * not declare them, so a connector cannot pass off its own refusal as one of the
 * job's (an `EXPIRY_OUT_OF_BOUNDS` the job did not decide).
 */
export const RESERVED_REFRESH_FAILURE_CODES: readonly string[] = [
  "CIRCUIT_OPEN",
  "EXPIRY_OUT_OF_BOUNDS",
  "FINALISE_REFUSED",
  "REFRESH_CODE_UNDECLARED",
  "REFRESH_ERROR",
  "REFRESH_OUTCOME_UNKNOWN",
  "REFRESH_TIMEOUT",
  "SCOPE_NOT_ALLOWED",
  "SCOPE_REDUCED",
  "SCOPE_WIDENED",
  "TOKEN_SHAPE_REFUSED",
  "TOKEN_UNREADABLE"
];

/** The most codes a connector may declare. */
export const MAX_DECLARED_FAILURE_CODES = 32;

/** Why a refresher's declared failure vocabulary is refused, or `null` when it is sound. */
export function failureCodesProblem(
  codes: readonly string[] | undefined
): string | null {
  if (!Array.isArray(codes) || codes.length === 0) {
    return "the refresher declares no failure codes (issue #1778, L3)";
  }

  if (codes.length > MAX_DECLARED_FAILURE_CODES) {
    return `the refresher declares more than ${MAX_DECLARED_FAILURE_CODES} failure codes`;
  }

  for (const code of codes) {
    if (typeof code !== "string" || !REFRESH_FAILURE_CODE.test(code)) {
      return "a declared failure code is not of the closed shape ^[A-Z][A-Z0-9_]{1,63}$";
    }

    if (RESERVED_REFRESH_FAILURE_CODES.includes(code)) {
      return `the failure code ${code} is the job's own and cannot be declared`;
    }
  }

  return null;
}

/**
 * The code a refresher's failure is audited under: the one it returned when it
 * declared it, else `REFRESH_CODE_UNDECLARED`. The value it returned is never
 * written (issue #1778, L3).
 */
export function auditedFailureCode(
  declared: readonly string[],
  code: unknown
): string {
  return typeof code === "string" && declared.includes(code)
    ? code
    : "REFRESH_CODE_UNDECLARED";
}

/** A token is opaque, printable and bounded; anything else is never stored. */
export const REFRESH_TOKEN_SHAPE = /^[\x21-\x7e]{16,2048}$/;

/**
 * Time budget of one leased attempt (issue #1778, audit L5).
 *
 * The lease is a compare-and-set column: while it is held no other run takes
 * the connection, and `completeRefresh` / `failRefresh` answer only to the
 * holder's version. Two answers lost in a row used to cost two provider
 * timeouts of 15 s against a 30 s lease, so a slow provider could outlast the
 * lease and the swap would race the next run. The budget is now explicit:
 *
 *   - every call of the refresher is CUT OFF at {@link REFRESH_CALL_DEADLINE_MS}
 *     (above the 15 s timeout of `buildSocialTokenHttp`, so the transport
 *     fails first in the ordinary case and this deadline only bounds a
 *     refresher that makes more than one request or never answers);
 *   - an attempt makes at most {@link MAX_REFRESH_CALLS_PER_LEASE} calls (the
 *     first, and one retry of a rotating refresher);
 *   - the job takes the lease for {@link refreshLeaseSeconds}: the calls
 *     together plus {@link REFRESH_LEASE_MARGIN_SECONDS} for the lease, the
 *     decryption and the swap transactions, so the lease outlives the attempt
 *     with margin.
 *
 * ## The margin is a margin, not a guarantee (issue #1825, audit L-b)
 *
 * The first margin (60 s, a 100 s lease) had NO room left in the worst case it
 * was sized for: the lease and decrypt transaction (up to the 30 s
 * `transaction_timeout`), two calls of 20 s and the swap transaction (30 s
 * again) add up to exactly 100 s, and time spent waiting for a pooled
 * connection is bounded by nothing here. The margin is now 90 s (a 130 s
 * lease): the same worst case with 30 s to spare for the pool. It is still not
 * a hard bound. A pool that stays saturated longer than that, or a database
 * that stalls past its own timeouts, can still let the lease lapse before the
 * swap; the consequence is `lease_lost` (the swap stores nothing, the next run
 * leases again), never a corrupted grant, because `completeRefresh` and
 * `failRefresh` answer only to the version the lease was taken at.
 */
export const REFRESH_CALL_DEADLINE_MS = 20_000;
export const MAX_REFRESH_CALLS_PER_LEASE = 2;
export const REFRESH_LEASE_MARGIN_SECONDS = 90;

/** The lease, in seconds, an attempt with this per-call deadline holds. */
export function refreshLeaseSeconds(
  callDeadlineMs: number = REFRESH_CALL_DEADLINE_MS
): number {
  return (
    Math.ceil((MAX_REFRESH_CALLS_PER_LEASE * callDeadlineMs) / 1000) +
    REFRESH_LEASE_MARGIN_SECONDS
  );
}

/** The initial refresh window of owner decision Q7: 14 days before expiry. */
export const DEFAULT_REFRESH_WINDOW_SECONDS = 14 * 24 * 60 * 60;
/** The initial retry interval of owner decision Q7: hourly. */
export const DEFAULT_REFRESH_RETRY_SECONDS = 60 * 60;

/** Bounds of the two configurable values (the transition guard caps a lease at two hours). */
export const MIN_REFRESH_WINDOW_SECONDS = 60;
export const MAX_REFRESH_WINDOW_SECONDS = 180 * 24 * 60 * 60;
export const MIN_REFRESH_RETRY_SECONDS = 60;
export const MAX_REFRESH_RETRY_SECONDS = 2 * 60 * 60;

/** A whole number of seconds inside `[min, max]`, else `null`. */
export function parseBoundedSeconds(
  raw: string | undefined,
  min: number,
  max: number
): number | null {
  const text = raw?.trim() ?? "";

  if (!/^[0-9]{1,9}$/.test(text)) return null;

  const value = Number(text);

  return value >= min && value <= max ? value : null;
}

/**
 * How many failed attempts a grant survives before it ends: enough hourly (or
 * whatever the interval is) retries to cover the WHOLE refresh window, because
 * after the window the token itself is dead anyway. A short fixed cap would let
 * a one-hour provider outage end every 60-day grant (Q7: hourly retry).
 *
 * A grant WITH a refresh token outlives its access token, so it survives at
 * least {@link REFRESH_TOKEN_OUTAGE_SECONDS} whatever the window is (ADR-0205):
 * a token of one hour would else end after one bad hour.
 */
export function maxRefreshFailures(
  windowSeconds: number,
  retrySeconds: number,
  hasRefreshToken = false
): number {
  const covered = hasRefreshToken
    ? Math.max(windowSeconds, REFRESH_TOKEN_OUTAGE_SECONDS)
    : windowSeconds;

  return Math.min(
    MAX_REFRESH_ATTEMPTS,
    Math.max(5, Math.ceil(covered / retrySeconds))
  );
}

/** The provider outage a grant with a refresh token survives: seven days. */
export const REFRESH_TOKEN_OUTAGE_SECONDS = 7 * 86_400;
/** Seven days at the shortest retry interval a refresher may ask for (60 s). */
const MAX_REFRESH_ATTEMPTS = REFRESH_TOKEN_OUTAGE_SECONDS / 60;

export type ScopeVerdict =
  | { ok: true }
  | {
      ok: false;
      code: "SCOPE_NOT_ALLOWED" | "SCOPE_WIDENED" | "SCOPE_REDUCED";
    };

/** Scope names compared as sets: order and repeats carry no meaning. */
function scopeSet(scopes: readonly string[]): Set<string> {
  return new Set(scopes);
}

/**
 * The allow-list rule, before and after the provider call. `stored` is what the
 * grant holds; `reported` is what the refreshed token claims (`null` = not
 * reported, which keeps the stored set). An empty allow-list admits nothing.
 */
export function checkRefreshScopes(
  allowed: readonly string[],
  stored: readonly string[],
  reported: readonly string[] | null
): ScopeVerdict {
  const allow = scopeSet(allowed);
  const have = scopeSet(stored);

  for (const scope of have) {
    if (!allow.has(scope)) return { ok: false, code: "SCOPE_NOT_ALLOWED" };
  }

  if (reported === null) return { ok: true };

  const now = scopeSet(reported);

  for (const scope of now) {
    if (!have.has(scope)) return { ok: false, code: "SCOPE_WIDENED" };
  }
  for (const scope of have) {
    if (!now.has(scope)) return { ok: false, code: "SCOPE_REDUCED" };
  }

  return { ok: true };
}
