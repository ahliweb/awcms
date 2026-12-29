/**
 * One tenant's pass of the token-refresh job (`social-publishing:token-refresh`,
 * ADR-0174 slice S3, Issue #1473). Provider-neutral: the provider I/O is a
 * {@link ChannelTokenRefresher} the job composes from the connector
 * (`social_publishing/infrastructure`, owner decision Q8 (a)); the state machine
 * is `connection-directory.ts` (`acquireRefreshLease`, `completeRefresh`,
 * `failRefresh`), called with this job's own transaction, so the grants and the
 * guard of `awcms_social_token` (sql/479, sql/482, sql/670) decide which
 * statements are possible. Nothing here writes a connection or a secret by hand.
 *
 * ## One candidate, three short transactions around one provider call
 *
 *   1. LEASE (transaction): take the compare-and-set lease (one winner of N
 *      racers), decrypt the current tokens, commit. The provider answer is
 *      never awaited inside a transaction (ADR-0148 I10).
 *   2. CALL (no transaction): the per-provider circuit breaker is consulted
 *      BEFORE the lease (an open breaker leases nothing), then the refresher
 *      runs. A rotating refresher whose answer was lost is tried ONCE more with
 *      the same token and then ends the grant, never looping on a credential
 *      that may be dead (ADR-0174 section 4). The call is SKIPPED when the
 *      stored scopes already fall outside the provider's allow-list: the grant
 *      ends (`SCOPE_NOT_ALLOWED`) and the provider is never asked.
 *   3. SWAP or FAIL (transaction): the answer is checked (token shape, expiry
 *      bounds, the per-provider scope allow-list), then `completeRefresh`
 *      swaps the tokens atomically under the lease version, or `failRefresh`
 *      backs off / ends the grant, with an audit row of closed values.
 *
 * ## Selection never starves and names only what it will process
 *
 * Only `active` connections of a composed provider and purpose whose token expires inside
 * that provider's window and whose lease is free are selected (SQL), nearest
 * expiry first. A connection that fails leaves the filter at once (its lease is
 * pushed out by the retry interval), one that expires leaves it for good, and
 * a provider whose breaker is open is excluded for the rest of the run, so a
 * dead provider cannot hold the head of the queue above the batch limit. Each
 * connection is attempted at most once per run.
 *
 * One connection's error never stops the next, and the caller isolates one
 * tenant's error from the others (audit lesson 7).
 *
 * ## The time of an attempt is bounded (issue #1778, audit L5)
 *
 * Every call of a refresher is cut off at `callDeadlineMs` (20 s by default,
 * above the 15 s transport timeout), an attempt makes at most two calls, and
 * the lease is taken for `refreshLeaseSeconds(callDeadlineMs)`: both calls plus
 * a 90 s margin for the lease, decryption and swap transactions (issue #1825,
 * L-b: 30 s for each of those transactions at its timeout, and 30 s for the
 * pool). The lease thus outlives the attempt that holds it with margin; it is
 * not a hard guarantee (see `REFRESH_LEASE_MARGIN_SECONDS`): a lapsed lease is
 * `lease_lost`, not a corrupted grant.
 *
 * ## Failure codes are declared, errors are tuples (issue #1778, L3 and L6)
 *
 * A code the refresher returns is audited only when its connector declared it
 * (`failureCodes`); any other becomes `REFRESH_CODE_UNDECLARED`. An unexpected
 * error on a connection is reported as the closed tuple
 * `{connectionId, sqlstate}` and nothing of the error's text.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import {
  getProviderCircuitBreaker,
  type CircuitPermit
} from "../../../lib/database/circuit-breaker";
import {
  DEFAULT_REFRESH_RETRY_SECONDS,
  DEFAULT_REFRESH_WINDOW_SECONDS,
  REFRESH_CALL_DEADLINE_MS,
  REFRESH_TOKEN_SHAPE,
  auditedFailureCode,
  checkRefreshScopes,
  maxRefreshFailures,
  refreshLeaseSeconds,
  type ChannelTokenRefresher,
  type TokenRefreshInput,
  type TokenRefreshResult
} from "../domain/channel-token-refresh";
import type { ConnectionPurpose } from "../domain/connection-purpose";
import {
  acquireRefreshLease,
  completeRefresh,
  failRefresh,
  recordRefreshOutcome
} from "./connection-directory";
import { SecretStoreError, type SecretStorePort } from "./secret-store";
import { recordTokenRefreshOutcome } from "./token-metrics";

export const DEFAULT_MAX_REFRESHES_PER_TENANT = 100;
const SELECTION_BATCH = 25;
/** The transition guard of sql/479 refuses an expiry past one year. */
const MAX_EXPIRY_SECONDS = 365 * 24 * 60 * 60;

export type TokenRefreshRunOptions = {
  store: SecretStorePort;
  /** The connectors switched on for this run; an empty list refreshes nothing. */
  refreshers: readonly ChannelTokenRefresher[];
  correlationId: string;
  /** Start refreshing this many seconds before expiry (owner decision Q7); a refresher may override. */
  windowSeconds?: number;
  /** Seconds between two attempts after a failure (owner decision Q7); a refresher may override. */
  retrySeconds?: number;
  maxRefreshesPerTenant?: number;
  /**
   * The most one call of a refresher may take before it is cut off (issue
   * #1778, L5); the lease the job takes is sized to it (`refreshLeaseSeconds`).
   * Tests only: a smaller value than {@link REFRESH_CALL_DEADLINE_MS}.
   */
  callDeadlineMs?: number;
  /**
   * Where an UNEXPECTED error on one connection is reported (issue #1778, L6):
   * a closed tuple, never the error (an error may quote a token). Defaults to
   * a structured log line carrying exactly this tuple.
   */
  onConnectionError?: (tuple: ConnectionErrorTuple) => void;
  /** Tests only: the clock of the circuit breaker. */
  now?: () => Date;
};

/** What is known of an unexpected error on one connection: where, and the SQLSTATE if the database raised it. */
export type ConnectionErrorTuple = { connectionId: string; sqlstate: string };

/**
 * The SQLSTATE a Bun.SQL error carries in `errno` (never in `code`), when it
 * has the five-character shape; `none` for anything else (a thrown Error, a
 * store failure): the tuple holds no text of the error.
 */
export function sqlstateOf(error: unknown): string {
  const errno =
    typeof error === "object" && error !== null
      ? (error as { errno?: unknown }).errno
      : undefined;

  return typeof errno === "string" && /^[0-9A-Z]{5}$/.test(errno)
    ? errno
    : "none";
}

function reportConnectionError(
  options: TokenRefreshRunOptions,
  connectionId: string,
  error: unknown
): void {
  const tuple: ConnectionErrorTuple = {
    connectionId,
    sqlstate: sqlstateOf(error)
  };

  try {
    if (options.onConnectionError) {
      options.onConnectionError(tuple);

      return;
    }

    log("error", "social_token_refresh.connection_error", {
      moduleKey: "channel_accounts",
      correlationId: options.correlationId,
      connectionId: tuple.connectionId,
      sqlstate: tuple.sqlstate
    });
  } catch {
    // tx-swallow-ok: no transaction is open here; reporting must never turn
    // one connection's error into the next one's.
  }
}

export type TenantRefreshResult = {
  /** Connections a lease was taken for. */
  attempted: number;
  refreshed: number;
  /** Failed and will be retried after the retry interval. */
  failed: number;
  /** The grant ended: the person must authorise again. */
  reauthorisationRequired: number;
  /** Another holder took the lease first, or the grant changed meanwhile. */
  leaseLost: number;
  /** Providers whose open circuit breaker stopped their connections this run. */
  providersSkipped: number;
  /** Unexpected errors (not provider refusals): the job exits non-zero when any occurred. */
  errors: number;
};

function inTenantWork<T>(
  sql: Bun.SQL,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(sql, tenantId, fn, {
    workClass: "background_sync"
  });
}

type Candidate = { id: string; provider: string; purpose: ConnectionPurpose };

type Leased = {
  connectionId: string;
  provider: string;
  leaseVersion: number;
  externalSubjectId: string | null;
  grantedScopes: string[];
  accessToken: string;
  refreshToken: string | null;
};

type LeaseOutcome =
  | { outcome: "leased"; lease: Leased }
  | { outcome: "contended" }
  /** A token that cannot be read (a retired key, a damaged row): the lease is held, the caller fails it. */
  | { outcome: "unreadable"; leaseVersion: number; now: Date };

/**
 * The refresh window and retry interval of one provider: the refresher's own
 * or the job's, whichever applies.
 */
function policyOf(
  refresher: ChannelTokenRefresher,
  options: TokenRefreshRunOptions,
  hasRefreshToken = false
): { windowSeconds: number; retrySeconds: number; maxFailures: number } {
  const windowSeconds =
    refresher.windowSeconds ??
    options.windowSeconds ??
    DEFAULT_REFRESH_WINDOW_SECONDS;
  const retrySeconds =
    refresher.retrySeconds ??
    options.retrySeconds ??
    DEFAULT_REFRESH_RETRY_SECONDS;

  return {
    windowSeconds,
    retrySeconds,
    maxFailures: maxRefreshFailures(
      windowSeconds,
      retrySeconds,
      hasRefreshToken
    )
  };
}

/** Candidates in SQL, nearest expiry first; names only what the job will process. */
async function selectCandidates(
  tx: Bun.SQL,
  tenantId: string,
  targets: readonly {
    provider: string;
    purpose: ConnectionPurpose;
    windowSeconds: number;
  }[],
  excludeIds: readonly string[],
  limit: number
): Promise<Candidate[]> {
  if (targets.length === 0 || limit <= 0) return [];

  return (await tx`
    SELECT c.id, c.provider, c.purpose
    FROM awcms_channel_provider_connections AS c
    JOIN unnest(
      ${tx.array(
        targets.map((target) => target.provider),
        "text"
      )}::text[],
      ${tx.array(
        targets.map((target) => target.purpose),
        "text"
      )}::text[],
      ${tx.array(
        targets.map((target) => String(target.windowSeconds)),
        "text"
      )}::text[]
    ) AS w(provider, purpose, window_seconds)
      ON w.provider = c.provider AND w.purpose = c.purpose
    WHERE c.tenant_id = ${tenantId}
      AND c.grant_state = 'active'
      AND c.auth_mode = 'oauth2'
      AND c.access_secret_id IS NOT NULL
      AND c.expires_at IS NOT NULL
      AND c.expires_at <= now() + make_interval(secs => w.window_seconds::int)
      AND (c.refresh_lease_until IS NULL OR c.refresh_lease_until <= now())
      AND c.id <> ALL(${tx.array([...excludeIds], "uuid")})
    ORDER BY c.expires_at, c.id
    LIMIT ${limit}
  `) as Candidate[];
}

/** Transaction 1: the lease and the decrypted current tokens. */
async function leaseAndLoad(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  candidate: Candidate,
  leaseSeconds: number
): Promise<LeaseOutcome> {
  const clock = (await tx`SELECT now() AS now`) as { now: Date }[];
  const now = clock[0]!.now;
  const lease = await acquireRefreshLease(
    tx,
    tenantId,
    candidate.id,
    now,
    leaseSeconds
  );

  if (!lease.acquired) return { outcome: "contended" };

  const rows = (await tx`
    SELECT access_secret_id, refresh_secret_id, granted_scopes,
           external_subject_id
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
  `) as {
    access_secret_id: string | null;
    refresh_secret_id: string | null;
    granted_scopes: string[];
    external_subject_id: string | null;
  }[];
  const row = rows[0]!;

  try {
    const accessToken = await store.resolve(tx, {
      tenantId,
      secretId: row.access_secret_id!,
      purpose: "provider_access_token"
    });
    const refreshToken = row.refresh_secret_id
      ? await store.resolve(tx, {
          tenantId,
          secretId: row.refresh_secret_id,
          purpose: "provider_refresh_token"
        })
      : null;

    return {
      outcome: "leased",
      lease: {
        connectionId: candidate.id,
        provider: candidate.provider,
        leaseVersion: lease.leaseVersion,
        externalSubjectId: row.external_subject_id,
        grantedScopes: row.granted_scopes,
        accessToken,
        refreshToken
      }
    };
  } catch (error) {
    // tx-swallow-ok: only a SecretStoreError is kept, and it is raised by the
    // store in JS after its SELECT succeeded (no row, or a ciphertext that does
    // not authenticate): no database error, the transaction is healthy. A
    // missing key ring and any other error, a database one included, rethrow.
    if (
      error instanceof SecretStoreError &&
      error.code !== "KEY_RING_UNAVAILABLE"
    ) {
      return {
        outcome: "unreadable",
        leaseVersion: lease.leaseVersion,
        now
      };
    }

    throw error;
  }
}

/**
 * One call of the refresher, cut off at `deadlineMs` (issue #1778, L5): an
 * answer that has not come by then is a LOST answer (`unknown`) and its result
 * is discarded, so the time a lease is held is bounded by the budget
 * `refreshLeaseSeconds` is sized to.
 *
 * Issue #1825 (audit L-c): the cut-off is also CANCELLED. The call receives an
 * `AbortSignal` that is aborted the moment the deadline passes, so a refresher
 * that honours it stops instead of running on unobserved; for a refresher that
 * rotates the refresh token that is what keeps the one retry with the same
 * token from running beside the first call (a provider reads two uses of a
 * rotating token as a reuse). A call that has already finished is never
 * aborted, and a refresher that ignores the signal behaves as before: the late
 * answer is dropped.
 */
const DEADLINE_PASSED = Symbol("refresh-call-deadline");

async function callWithDeadline(
  refresher: ChannelTokenRefresher,
  input: Omit<TokenRefreshInput, "signal">,
  deadlineMs: number
): Promise<TokenRefreshResult | typeof DEADLINE_PASSED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const pending = refresher.refresh({ ...input, signal: controller.signal });
  const timeout = new Promise<typeof DEADLINE_PASSED>((resolve) => {
    timer = setTimeout(() => {
      // Resolve first: aborting may reject `pending` synchronously, and the
      // verdict of this call is the deadline, not the abort it caused.
      resolve(DEADLINE_PASSED);
      controller.abort();
    }, deadlineMs);
  });

  // A call that outlives the deadline (one that ignores the signal): whatever
  // it later settles with is dropped, and a late rejection must not surface as
  // an unhandled one.
  pending.catch(() => undefined);

  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function callOnce(
  refresher: ChannelTokenRefresher,
  tenantId: string,
  lease: Leased,
  clock: () => Date,
  reserved: CircuitPermit | null,
  deadlineMs: number
): Promise<TokenRefreshResult> {
  const breaker = getProviderCircuitBreaker(
    `social-refresh-${refresher.provider}`
  );
  const permit = reserved ?? breaker.tryAcquire(clock());

  if (!permit) {
    // Only the second attempt of a rotating refresher can land here (the first
    // holds the permit it reserved before the lease): the breaker opened in
    // between, so nothing is sent.
    return {
      outcome: "failed",
      code: "CIRCUIT_OPEN",
      permanent: false,
      unknown: false
    };
  }

  try {
    const answered = await callWithDeadline(
      refresher,
      {
        tenantId,
        connectionId: lease.connectionId,
        provider: lease.provider,
        externalSubjectId: lease.externalSubjectId,
        accessToken: lease.accessToken,
        refreshToken: lease.refreshToken,
        grantedScopes: lease.grantedScopes
      },
      deadlineMs
    );
    // Issue #1778, L3: a code the CONNECTOR returned and did not declare is
    // never carried on, so it can reach neither the audit trail nor a log. The
    // job's own verdict on a deadline passed is not the connector's code.
    const result: TokenRefreshResult =
      answered === DEADLINE_PASSED
        ? {
            outcome: "failed",
            code: "REFRESH_TIMEOUT",
            permanent: false,
            unknown: true
          }
        : answered.outcome === "failed"
          ? {
              ...answered,
              code: auditedFailureCode(refresher.failureCodes, answered.code)
            }
          : answered;

    // The provider ANSWERED unless the verdict is a lost answer or a
    // retryable fault: an authoritative "invalid grant" is a healthy provider.
    if (result.outcome === "failed" && (result.unknown || !result.permanent)) {
      breaker.recordFailure(clock());
    } else {
      breaker.recordSuccess(clock());
    }

    return result;
  } catch {
    // The error is not logged: a refresher's error may quote what it sent.
    breaker.recordFailure(clock());

    return {
      outcome: "failed",
      code: "REFRESH_ERROR",
      permanent: false,
      unknown: true
    };
  } finally {
    permit.release();
  }
}

type Verdict =
  | {
      kind: "swap";
      tokens: {
        accessToken: string;
        refreshToken: string | null;
        refreshExpiresAt?: Date | null;
        expiresAt: Date | null;
      };
    }
  | { kind: "fail"; code: string; permanent: boolean };

/**
 * What to do with an answer, decided in memory: token shape, the expiry bound
 * of the transition guard, and the scope allow-list on the reported scopes.
 */
function judge(
  refresher: ChannelTokenRefresher,
  lease: Leased,
  result: TokenRefreshResult,
  dbNow: Date
): Verdict {
  if (result.outcome === "failed") {
    // The code was reduced to the connector's declared vocabulary (or a
    // job code) where the call returned: see `callOnce`.
    return { kind: "fail", code: result.code, permanent: result.permanent };
  }

  const scopes = checkRefreshScopes(
    refresher.allowedScopes,
    lease.grantedScopes,
    result.grantedScopes
  );

  if (!scopes.ok) {
    // The new token is discarded: a refresh is never how a grant gains or
    // silently loses authority.
    return { kind: "fail", code: scopes.code, permanent: true };
  }

  const rotates = refresher.rotatesRefreshToken;

  if (
    !REFRESH_TOKEN_SHAPE.test(result.accessToken) ||
    (result.refreshToken !== null &&
      !REFRESH_TOKEN_SHAPE.test(result.refreshToken))
  ) {
    return { kind: "fail", code: "TOKEN_SHAPE_REFUSED", permanent: rotates };
  }

  const outOfBounds = (date: Date | null | undefined) =>
    date instanceof Date &&
    (date.getTime() <= dbNow.getTime() ||
      date.getTime() > dbNow.getTime() + MAX_EXPIRY_SECONDS * 1000);

  if (
    outOfBounds(result.expiresAt) ||
    (result.refreshToken !== null && outOfBounds(result.refreshExpiresAt))
  ) {
    return { kind: "fail", code: "EXPIRY_OUT_OF_BOUNDS", permanent: rotates };
  }

  return {
    kind: "swap",
    tokens: {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      refreshExpiresAt: result.refreshExpiresAt,
      expiresAt: result.expiresAt
    }
  };
}

type Settled = "refreshed" | "failed" | "reauthorisation" | "lease_lost";

/** Transaction 3: swap or fail, under the lease version. */
async function settle(
  sql: Bun.SQL,
  tenantId: string,
  options: TokenRefreshRunOptions,
  refresher: ChannelTokenRefresher,
  lease: Leased,
  result: TokenRefreshResult
): Promise<Settled> {
  const policy = policyOf(refresher, options, lease.refreshToken !== null);

  return inTenantWork(sql, tenantId, async (tx) => {
    const clock = (await tx`SELECT now() AS now`) as { now: Date }[];
    const dbNow = clock[0]!.now;
    const verdict = judge(refresher, lease, result, dbNow);

    if (verdict.kind === "swap") {
      const done = await completeRefresh(
        tx,
        options.store,
        tenantId,
        lease.connectionId,
        lease.leaseVersion,
        verdict.tokens
      );

      return done.outcome === "refreshed" ? "refreshed" : "lease_lost";
    }

    return failAttempt(
      tx,
      tenantId,
      options,
      lease.connectionId,
      lease.provider,
      lease.leaseVersion,
      verdict,
      policy,
      dbNow
    );
  });
}

async function failAttempt(
  tx: Bun.SQL,
  tenantId: string,
  options: TokenRefreshRunOptions,
  connectionId: string,
  provider: string,
  leaseVersion: number,
  verdict: { code: string; permanent: boolean },
  policy: { retrySeconds: number; maxFailures: number },
  now: Date
): Promise<Settled> {
  const failed = await failRefresh(
    tx,
    tenantId,
    connectionId,
    leaseVersion,
    {
      permanent: verdict.permanent,
      // The token role has no account write (sql/670): the grant ends and the
      // dispatcher refuses a grant that is not `active`.
      degradeAccounts: false,
      retryAfterSeconds: policy.retrySeconds,
      maxFailures: policy.maxFailures
    },
    now
  );

  if (failed.outcome === "lease_lost") return "lease_lost";

  await recordRefreshOutcome(tx, {
    tenantId,
    connectionId,
    provider,
    code: verdict.code,
    reauthorisationRequired: failed.outcome === "expired",
    correlationId: options.correlationId
  });

  return failed.outcome === "expired" ? "reauthorisation" : "failed";
}

export async function runTokenRefreshForTenant(
  sql: Bun.SQL,
  tenantId: string,
  options: TokenRefreshRunOptions
): Promise<TenantRefreshResult> {
  const result: TenantRefreshResult = {
    attempted: 0,
    refreshed: 0,
    failed: 0,
    reauthorisationRequired: 0,
    leaseLost: 0,
    providersSkipped: 0,
    errors: 0
  };
  const clock = options.now ?? (() => new Date());
  const refresherOf = (candidate: Candidate) =>
    options.refreshers.find(
      (refresher) =>
        refresher.provider === candidate.provider &&
        (refresher.purpose ?? "publishing") === candidate.purpose
    )!;
  const blocked = new Set<string>();
  const seen = new Set<string>();
  const max = options.maxRefreshesPerTenant ?? DEFAULT_MAX_REFRESHES_PER_TENANT;
  // Issue #1778, L5: the time budget of one attempt and the lease sized to it.
  const deadlineMs = options.callDeadlineMs ?? REFRESH_CALL_DEADLINE_MS;
  const leaseSeconds = refreshLeaseSeconds(deadlineMs);

  while (result.attempted < max) {
    const targets = options.refreshers
      .filter((refresher) => !blocked.has(refresher.provider))
      .map((refresher) => ({
        provider: refresher.provider,
        purpose: refresher.purpose ?? ("publishing" as const),
        windowSeconds: policyOf(refresher, options).windowSeconds
      }));
    const batch = await inTenantWork(sql, tenantId, (tx) =>
      selectCandidates(
        tx,
        tenantId,
        targets,
        [...seen],
        Math.min(SELECTION_BATCH, max - result.attempted)
      )
    );

    if (batch.length === 0) break;

    for (const candidate of batch) {
      if (result.attempted >= max) break;

      seen.add(candidate.id);

      if (blocked.has(candidate.provider)) continue;

      const refresher = refresherOf(candidate);
      const breaker = getProviderCircuitBreaker(
        `social-refresh-${refresher.provider}`
      );

      // An open breaker leases nothing, and keeps the rest of this
      // provider's queue from holding the head of the selection. The permit
      // is reserved BEFORE the lease so a half-open probe is not lost to a
      // lease that is never used.
      const permit = breaker.tryAcquire(clock());

      if (!permit) {
        blocked.add(candidate.provider);
        result.providersSkipped += 1;
        recordTokenRefreshOutcome(candidate.provider, "circuit_open");
        continue;
      }

      let lease: Leased | null = null;

      try {
        const leased = await inTenantWork(sql, tenantId, (tx) =>
          leaseAndLoad(tx, options.store, tenantId, candidate, leaseSeconds)
        );

        if (leased.outcome === "contended") {
          permit.release();
          result.leaseLost += 1;
          recordTokenRefreshOutcome(candidate.provider, "lease_contended");
          continue;
        }

        result.attempted += 1;

        if (leased.outcome === "unreadable") {
          permit.release();
          const policy = policyOf(refresher, options);
          const settled = await inTenantWork(sql, tenantId, (tx) =>
            failAttempt(
              tx,
              tenantId,
              options,
              candidate.id,
              candidate.provider,
              leased.leaseVersion,
              { code: "TOKEN_UNREADABLE", permanent: true },
              policy,
              leased.now
            )
          );

          tally(result, settled, candidate.provider);
          continue;
        }

        lease = leased.lease;

        // Audit M4 of PR #1777: the allow-list holds on BOTH sides of the call.
        // The stored scopes are checked BEFORE it (the answer's scopes after,
        // in `judge`): a grant already holding a scope outside the provider's
        // list is not extended, and no token is sent to the provider for it.
        // The permit is released unused, so it records neither a success nor a
        // failure of a provider that was never asked.
        const stored = checkRefreshScopes(
          refresher.allowedScopes,
          lease.grantedScopes,
          null
        );
        let answer: TokenRefreshResult;

        if (!stored.ok) {
          permit.release();
          answer = {
            outcome: "failed",
            code: stored.code,
            permanent: true,
            unknown: false
          };
        } else {
          answer = await callOnce(
            refresher,
            tenantId,
            lease,
            clock,
            permit,
            deadlineMs
          );

          // A lost answer of a refresher that ROTATES the refresh token: the
          // stored one may already be dead. Try ONCE more with the same token;
          // never loop on a credential that may be dead (ADR-0174 section 4).
          if (
            answer.outcome === "failed" &&
            answer.unknown &&
            refresher.rotatesRefreshToken
          ) {
            answer = await callOnce(
              refresher,
              tenantId,
              lease,
              clock,
              null,
              deadlineMs
            );

            if (answer.outcome === "failed" && answer.unknown) {
              answer = {
                outcome: "failed",
                code: "REFRESH_OUTCOME_UNKNOWN",
                permanent: true,
                unknown: true
              };
            }
          }
        }

        tally(
          result,
          await settle(sql, tenantId, options, refresher, lease, answer),
          candidate.provider
        );
      } catch (error) {
        // tx-swallow-ok: no transaction is open here (pooled `sql`); the
        // failing transaction rolled back as a whole and the tokens are
        // discarded with this frame. The lease expires on its own.
        result.errors += 1;
        recordTokenRefreshOutcome(candidate.provider, "error");
        permit.release();
        // Issue #1778, L6: counted AND recorded, as a closed tuple (where, and
        // the SQLSTATE), never the error itself (it may quote a token).
        reportConnectionError(options, candidate.id, error);

        // A rotating provider may already have killed the stored refresh
        // token: end the grant rather than retry a credential that is dead.
        if (lease !== null && refresher.rotatesRefreshToken) {
          const held = lease;
          const policy = policyOf(refresher, options);

          try {
            tally(
              result,
              await inTenantWork(sql, tenantId, async (tx) => {
                const clockRows = (await tx`SELECT now() AS now`) as {
                  now: Date;
                }[];

                return failAttempt(
                  tx,
                  tenantId,
                  options,
                  held.connectionId,
                  held.provider,
                  held.leaseVersion,
                  { code: "FINALISE_REFUSED", permanent: true },
                  policy,
                  clockRows[0]!.now
                );
              }),
              held.provider
            );
          } catch (finaliseError) {
            // tx-swallow-ok: no transaction is open here (pooled `sql`); that
            // one rolled back as a whole. The lease expires on its own.
            reportConnectionError(options, candidate.id, finaliseError);
          }
        }
      }
    }
  }

  return result;
}

/**
 * Counts one settled attempt in the tenant's result and in the outcome metric
 * (the provider is a closed label, see `token-metrics.ts`). `lease_lost` here
 * is a swap refused AFTER the provider was called; a race lost before any call
 * is `lease_contended` where the lease is taken.
 */
function tally(
  result: TenantRefreshResult,
  settled: Settled,
  provider: string
): void {
  if (settled === "refreshed") {
    result.refreshed += 1;
    recordTokenRefreshOutcome(provider, "refreshed");
  } else if (settled === "failed") {
    result.failed += 1;
    recordTokenRefreshOutcome(provider, "failed");
  } else if (settled === "reauthorisation") {
    result.reauthorisationRequired += 1;
    recordTokenRefreshOutcome(provider, "reauthorisation_required");
  } else {
    result.leaseLost += 1;
    recordTokenRefreshOutcome(provider, "lease_lost");
  }
}
