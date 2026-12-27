import { fail, jsonResponse } from "../../modules/_shared/api-response";
import { IdempotencyRaceLostError } from "../../modules/_shared/idempotency";
import { admitPresentedCredential } from "../auth/presented-credential";
import { log } from "../logging/logger";
import { isPgBouncerMode, resolveStatementTimeoutMs } from "./client";
import { getDatabaseCircuitBreaker } from "./circuit-breaker";
import {
  acquireWorkClassSlot,
  getWorkClassSaturation,
  WorkClassQueueFullError,
  WorkClassTimeoutError,
  type WorkClass
} from "./work-class";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_QUEUE_TIMEOUT_MS = 2000;

/**
 * Issue #743 — `Retry-After` (seconds) attached to every `503 DATABASE_BUSY`
 * this function returns, so a well-behaved client backs off instead of
 * hammering an already-saturated/failing database ("controlled 503 instead
 * of cascading timeouts", the issue's own graceful-saturation requirement).
 * Two fixed, conservative constants rather than an exact remaining-time
 * computation: `circuit-breaker.ts` is a small, generic, shared abstraction
 * (also used by non-database providers) and deliberately does not expose
 * "ms until half-open" on its public `CircuitBreaker` interface — adding
 * that would widen a shared, already-reused contract for one caller's
 * cosmetic benefit. A fixed value is a normal, well-established pattern for
 * `Retry-After` on a `503`.
 */
const CIRCUIT_OPEN_RETRY_AFTER_SECONDS = 30;
const WORK_CLASS_BUSY_RETRY_AFTER_SECONDS = 2;
const CREDENTIAL_LANE_RETRY_AFTER_SECONDS = 1;

/** Postgres SQLSTATE classes that reflect bad/malformed CALLER INPUT, not a
 * database/infra failure, so they must not count against the shared circuit
 * breaker (Issue #599, extended by Issue #601):
 * - `22` — data exception (22P02 invalid_text_representation, 22003
 *   numeric_value_out_of_range, 22007 invalid_datetime_format, ...) — e.g. a
 *   non-UUID-shaped string compared/cast against a `uuid` column.
 * - `54` — program limit exceeded (54000, e.g. "index row size exceeds btree
 *   maximum" from an oversized caller-supplied value) — a property of the
 *   input, not of database health. `Idempotency-Key` is also bounded at the
 *   middleware; this is the defence in depth for any other unbounded value.
 * - `23` — integrity constraint violation (23503 foreign_key_violation,
 *   23505 unique_violation, 23514 check_violation, ...) — e.g. a
 *   caller-supplied reference doesn't exist, or a concurrent request won a
 *   uniqueness race.
 * Every other class (08 connection exception, 53 insufficient resources, 57
 * operator intervention, ...) still trips the breaker exactly as before —
 * only these three classes are excluded. */
const POSTGRES_CLIENT_INPUT_ERROR_CLASSES = ["22", "23", "54"];

function isPostgresClientInputError(error: unknown): boolean {
  if (!(error instanceof Bun.SQL.PostgresError)) {
    return false;
  }

  const sqlstate = String(error.errno);

  return POSTGRES_CLIENT_INPUT_ERROR_CLASSES.some((sqlstateClass) =>
    sqlstate.startsWith(sqlstateClass)
  );
}

/** SQLSTATE values (exact or class prefix) that reflect a database/infra
 * health problem and are therefore the ONLY failures counted by the circuit
 * breaker (Issue #1967): `08` connection exception, `53` insufficient
 * resources, `57P01`-`57P03` (admin shutdown, crash shutdown, cannot connect
 * now) and `58` system error. Deliberately NOT counted: `57014`
 * (statement_timeout / query cancel — a slow query of one tenant), `40*`
 * (serialization failure, deadlock) and `55P03` (lock_not_available) — those
 * are load/contention outcomes of one tenant's work, not database health. */
const POSTGRES_INFRA_SQLSTATE_PREFIXES = [
  "08",
  "53",
  "57P01",
  "57P02",
  "57P03",
  "58"
];

/**
 * Outcomes of load or of a conflict with another transaction: `57014`
 * (statement timeout or cancel), `40001` (serialization failure), `40P01`
 * (deadlock) and `55P03` (lock not available). The transaction was rolled back
 * and the same request can be sent again, so {@link withTenant} answers 503.
 */
const POSTGRES_RETRY_LATER_SQLSTATES = new Set([
  "57014",
  "40001",
  "40P01",
  "55P03"
]);

function isPostgresRetryLaterError(error: unknown): boolean {
  return (
    error instanceof Bun.SQL.PostgresError &&
    POSTGRES_RETRY_LATER_SQLSTATES.has(String(error.errno))
  );
}

/** Bun-raised (no SQLSTATE) connection-level error codes, e.g.
 * `ERR_POSTGRES_CONNECTION_CLOSED`, `ERR_POSTGRES_CONNECTION_TIMEOUT`. */
const BUN_POSTGRES_INFRA_CODE_PATTERN =
  /^ERR_POSTGRES_(CONNECTION|IDLE_TIMEOUT|LIFETIME_TIMEOUT|TLS|AUTHENTICATION|UNSUPPORTED_AUTH)/;

/**
 * Whether a failure of the gated transaction says something about DATABASE
 * HEALTH (and so may count against the shared, per-process, cross-tenant
 * circuit breaker). Only a `Bun.SQL.PostgresError` can: the driver raises its
 * own connection failures as `PostgresError` too, while any other error
 * (`TypeError`, a domain error, `DatabaseBusyError`, ...) can only have been
 * thrown by the handler `fn` running inside the transaction and says nothing
 * about the database.
 */
export function isPostgresInfrastructureError(error: unknown): boolean {
  if (!(error instanceof Bun.SQL.PostgresError)) {
    return false;
  }

  const sqlstate = error.errno ? String(error.errno) : "";

  if (sqlstate) {
    return POSTGRES_INFRA_SQLSTATE_PREFIXES.some((prefix) =>
      sqlstate.startsWith(prefix)
    );
  }

  return BUN_POSTGRES_INFRA_CODE_PATTERN.test(String(error.code ?? ""));
}

export function assertUuid(value: string): string {
  // The offending value is client-controlled in public routes: it must never
  // reach an error message or a log line.
  if (!UUID_PATTERN.test(value)) {
    throw new Error("Expected a UUID.");
  }

  return value;
}

/**
 * Returns `value` when it is a UUID and `null` otherwise. Public routes read
 * the tenant from client-controlled input (header, cookie, query) and use this
 * to answer `400 TENANT_REQUIRED` instead of letting `withTenant` throw.
 */
export function normalizeTenantId(
  value: string | null | undefined
): string | null {
  return typeof value === "string" && UUID_PATTERN.test(value) ? value : null;
}

export type WithTenantOptions = {
  /** Defaults to "interactive" (doc 16 §Connection pooling dan backpressure). */
  workClass?: WorkClass;
  /** Defaults to 2000ms. */
  queueTimeoutMs?: number;
};

/**
 * Thrown by `withTenantOrThrow` when the transaction was REFUSED before `fn`
 * ever ran — the circuit breaker was open, or the work class's bounded queue
 * rejected/timed out. Carries everything the HTTP shape carries, so a caller
 * that does sit on a request path can still answer `503` + `Retry-After`.
 *
 * The distinction that matters to a worker: this is "the database declined to
 * start the work", never "the work ran and found nothing". Those two are the
 * same value under the old `as T` cast, and that is the bug this type exists
 * to make unrepresentable.
 */
export class DatabaseBusyError extends Error {
  readonly code = "DATABASE_BUSY";
  readonly workClass: WorkClass;
  readonly retryAfterSeconds: number;
  /**
   * The very `503` {@link withTenant} would have returned for this refusal —
   * carried rather than rebuilt, so a caller on a request path that catches
   * this error answers with the identical status, body and `Retry-After` and
   * the two forms cannot drift apart.
   */
  readonly response: Response;

  constructor(
    message: string,
    workClass: WorkClass,
    retryAfterSeconds: number,
    response: Response
  ) {
    super(message);
    this.name = "DatabaseBusyError";
    this.workClass = workClass;
    this.retryAfterSeconds = retryAfterSeconds;
    this.response = response;
  }
}

/**
 * What the shared core produced. `rejected` covers every path that answers the
 * CALLER without running `fn` to completion: the two saturation refusals and
 * the idempotency race. Each carries both the HTTP form (for `withTenant`) and
 * the cause (for `withTenantOrThrow`), so neither wrapper has to reconstruct
 * what the other one knows.
 */
type TenantWorkOutcome<T> =
  | { status: "ok"; value: T }
  | { status: "rejected"; response: Response; cause: RejectionCause };

type RejectionCause =
  | { kind: "busy"; message: string; retryAfterSeconds: number }
  | { kind: "idempotency"; error: IdempotencyRaceLostError };

/**
 * Runs `fn` inside a tenant-scoped transaction, protected by the Issue 10.2
 * pool gate + circuit breaker (doc 16). This is the single highest-leverage
 * integration point: every existing endpoint already calls it, so extending it
 * here protects all of them without touching ~25 route files.
 *
 * Private, because its return type is the honest one and therefore awkward:
 * both public wrappers exist to turn `TenantWorkOutcome` into the shape their
 * own callers can actually handle.
 */
async function runTenantWork<T>(
  sql: Bun.SQL,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>,
  options?: WithTenantOptions
): Promise<TenantWorkOutcome<T>> {
  const safeTenantId = assertUuid(tenantId);

  return runGatedTransaction(
    sql,
    safeTenantId,
    async (tx) => {
      await tx.unsafe(`SET LOCAL app.current_tenant_id = '${safeTenantId}'`);
      await applyPgBouncerStatementTimeout(tx);

      return fn(tx);
    },
    options
  );
}

/**
 * Behind PgBouncer `statement_timeout` is not a connection startup parameter
 * (see `buildClient`), so it is scoped to the transaction instead. A plain
 * integer, never operator text.
 */
async function applyPgBouncerStatementTimeout(
  tx: Bun.TransactionSQL
): Promise<void> {
  if (isPgBouncerMode()) {
    await tx.unsafe(
      `SET LOCAL statement_timeout = ${resolveStatementTimeoutMs()}`
    );
  }
}

/** The `503 DATABASE_BUSY` answer: the database could not do the work just now. */
function databaseBusyResponse(
  message: string,
  retryAfterSeconds: number
): Response {
  return fail(503, "DATABASE_BUSY", message, {}, undefined, {
    "Retry-After": String(retryAfterSeconds),
    // A saturation answer describes a moment, not a resource: no shared cache
    // or CDN may store it and replay it to later clients.
    "Cache-Control": "no-store"
  });
}

const rolledBackResponses = new WeakSet<Response>();

/**
 * True for the `503` that {@link withTenant} answers with when the database
 * rolled the transaction back, as opposed to one that refused it before `fn`.
 */
export function isRolledBackResponse(response: Response): boolean {
  return rolledBackResponses.has(response);
}

/** The answer to a statement timeout, serialization failure, deadlock or lock timeout. */
function rolledBackResponse(sqlstate: string): Response {
  log("warning", "database.request.rolled_back", {
    moduleKey: "database-connectivity",
    sqlstate
  });

  // A statement that ran into its timeout is not worth repeating sooner than
  // that timeout.
  const response = databaseBusyResponse(
    "The database could not complete the request. Try again.",
    sqlstate === "57014"
      ? Math.max(
          WORK_CLASS_BUSY_RETRY_AFTER_SECONDS,
          Math.ceil(resolveStatementTimeoutMs() / 1000)
        )
      : WORK_CLASS_BUSY_RETRY_AFTER_SECONDS
  );
  rolledBackResponses.add(response);

  return response;
}

/**
 * The entry of every tenant transaction. An unknown credential from a source
 * that keeps failing waits for its turn here, before it holds a breaker permit,
 * a work-class slot or a connection (`lib/auth/presented-credential.ts`).
 * Everything else passes straight through.
 */
async function runGatedTransaction<T>(
  sql: Bun.SQL,
  tenantIdForLog: string | null,
  work: (tx: Bun.TransactionSQL) => Promise<T>,
  options?: WithTenantOptions
): Promise<TenantWorkOutcome<T>> {
  const admission = await admitPresentedCredential(tenantIdForLog);

  if (!admission.admitted) {
    const message =
      "Too many failed sign-in checks from this address. Try again in a moment.";

    return {
      status: "rejected",
      response: fail(429, "RATE_LIMITED", message, {}, undefined, {
        "Retry-After": String(CREDENTIAL_LANE_RETRY_AFTER_SECONDS),
        "Cache-Control": "no-store"
      }),
      cause: {
        kind: "busy",
        message,
        retryAfterSeconds: CREDENTIAL_LANE_RETRY_AFTER_SECONDS
      }
    };
  }

  try {
    return await runSlottedTransaction(sql, tenantIdForLog, work, options);
  } finally {
    admission.release();
  }
}

/**
 * The gate + breaker + transaction + verdict skeleton shared by every tenant
 * transaction. `work` is responsible for binding the tenant context (and
 * running the caller's `fn`) as the FIRST thing it does in the transaction;
 * everything around it — the breaker permit, the work-class slot, the
 * rejection shapes and the breaker verdict — is identical for the by-id and
 * by-code entry points, which is why it is one function and not two copies.
 *
 * `tenantIdForLog` is `null` only when the tenant is not known until `work`
 * resolves it (the by-code entry point).
 */
async function runSlottedTransaction<T>(
  sql: Bun.SQL,
  tenantIdForLog: string | null,
  work: (tx: Bun.TransactionSQL) => Promise<T>,
  options?: WithTenantOptions
): Promise<TenantWorkOutcome<T>> {
  const safeTenantId = tenantIdForLog;
  const workClass = options?.workClass ?? "interactive";
  const queueTimeoutMs = options?.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
  const breaker = getDatabaseCircuitBreaker();
  const now = new Date();

  const busy = (message: string, retryAfterSeconds: number) =>
    ({
      status: "rejected",
      response: databaseBusyResponse(message, retryAfterSeconds),
      cause: { kind: "busy", message, retryAfterSeconds }
    }) satisfies TenantWorkOutcome<T>;

  // Issue #1409: reserves the single half-open probe (per process). Every
  // path below that ends WITHOUT a breaker verdict must hand it back, or the
  // breaker would hold half_open until the probe timeout expires.
  const permit = breaker.tryAcquire(now);

  if (!permit) {
    return busy(
      "Database circuit breaker is open.",
      CIRCUIT_OPEN_RETRY_AFTER_SECONDS
    );
  }

  let slot;

  try {
    slot = await acquireWorkClassSlot(workClass, queueTimeoutMs);
  } catch (error) {
    permit.release();

    if (error instanceof WorkClassQueueFullError) {
      // Issue #743 — rejected immediately (queue was already at its bounded
      // cap), never actually waited. Distinct log event from the
      // timeout-after-waiting case below, so operators/dashboards can tell
      // "instant reject" apart from "waited the full timeout".
      log("warning", "database.pool.rejected", {
        moduleKey: "database-connectivity",
        workClass,
        queueDepth: error.queueDepth,
        saturation: getWorkClassSaturation()
      });

      return busy(
        `Database work-class "${workClass}" queue is full; rejected immediately.`,
        WORK_CLASS_BUSY_RETRY_AFTER_SECONDS
      );
    }

    if (error instanceof WorkClassTimeoutError) {
      log("warning", "database.pool.saturated", {
        moduleKey: "database-connectivity",
        workClass,
        queueTimeoutMs,
        saturation: getWorkClassSaturation()
      });

      return busy(
        `Database work-class "${workClass}" is saturated.`,
        WORK_CLASS_BUSY_RETRY_AFTER_SECONDS
      );
    }

    throw error;
  }

  try {
    const result = await sql.begin(work);

    breaker.recordSuccess(new Date());

    return { status: "ok", value: result };
  } catch (error) {
    if (error instanceof IdempotencyRaceLostError) {
      // Benign concurrency outcome, not a database/infra failure — skip the
      // circuit breaker so bursty duplicate-submit traffic can't false-trip it.
      log("info", "idempotency.race_lost", {
        moduleKey: "database-connectivity",
        tenantId: safeTenantId ?? undefined,
        requestScope: error.requestScope,
        idempotencyKeyHash: error.idempotencyKeyHash,
        replayed: error.replay !== null
      });

      return {
        status: "rejected",
        // Same key + same request hash as the winner — honor the ordinary
        // "hash sama -> replay" rule even under the race, instead of forcing
        // a same-payload retry into a 409 it wouldn't have gotten had it lost
        // the race by a few milliseconds less.
        response: error.replay
          ? jsonResponse(error.replay.responseBody, {
              status: error.replay.responseStatus
            })
          : fail(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Idempotency-Key was already used with a different request."
            ),
        cause: { kind: "idempotency", error }
      };
    }

    if (isPostgresClientInputError(error)) {
      log("info", "database.client_input_error_excluded", {
        moduleKey: "database-connectivity",
        tenantId: safeTenantId ?? undefined,
        sqlstate: (error as InstanceType<typeof Bun.SQL.PostgresError>).errno
      });
    } else if (isPostgresInfrastructureError(error)) {
      breaker.recordFailure(new Date());
    } else {
      // Issue #1967: a query timeout (57014), deadlock/serialization (40*),
      // lock timeout (55P03) or an exception thrown by the handler is the
      // load or bug of one tenant's work, not database ill health. Counting it
      // would let five such failures return 503 DATABASE_BUSY to every tenant
      // on this instance. No verdict: the `finally` hands a probe back.
      log("info", "database.non_infrastructure_error_excluded", {
        moduleKey: "database-connectivity",
        tenantId: safeTenantId ?? undefined,
        errorKind:
          error instanceof Bun.SQL.PostgresError ? "postgres" : "handler",
        sqlstate:
          error instanceof Bun.SQL.PostgresError ? error.errno : undefined
      });
    }

    throw error;
  } finally {
    // No-op once recordSuccess/recordFailure resolved the probe; frees it for
    // the no-verdict exits (idempotency race, client-input error).
    permit.release();
    slot.release();
  }
}

/**
 * The request-path form. A refusal comes back AS the `503`/`409` `Response` it
 * should be sent as (also a statement timeout, serialization failure, deadlock
 * or lock timeout; the `OrThrow` forms still throw the database error), so the ~390 handlers whose `fn` already returns a
 * `Response` are unchanged: `Response | Response` is `Response`.
 *
 * ## Why the return type grew a `| Response`
 *
 * The signature used to be `Promise<T>`, and the header said "in practice
 * every real call site uses `T = Response`". That stopped being true long
 * before anyone noticed, and the `as T` casts handed a refusal back as a value
 * of whatever type the caller asked for — invisibly, since a cast is precisely
 * the instruction "stop checking".
 *
 * The damage was not hypothetical. `purgeExpiredAuditEvents` declares
 * `Promise<number>`; under a saturated `maintenance` class (ONE slot) it
 * returned a `Response`. `runBoundedBatches` loops "until a pass returns
 * `count: 0`" — and a `Response` is never `=== 0`, so a job whose entire
 * purpose is to back off ran its full 50 passes per tenant AGAINST AN
 * ALREADY-REFUSING DATABASE, then reported `totalCount` as the string
 * `"0[object Response]…"`, because `number + Response` is concatenation.
 * Backpressure inverted into load, and the run reported success.
 *
 * A handler whose `fn` returns data now has to narrow, and narrowing is also
 * the fix — `if (result instanceof Response) return result;` forwards the
 * `503` with its `Retry-After` intact. Callers that are not serving a request
 * want {@link withTenantOrThrow}: for them a `Response` is not an answer, and
 * discarding an ignored return value would put the hole straight back.
 */
export async function withTenant<T>(
  sql: Bun.SQL,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>,
  options?: WithTenantOptions
): Promise<T | Response> {
  try {
    const outcome = await runTenantWork(sql, tenantId, fn, options);

    return outcome.status === "ok" ? outcome.value : outcome.response;
  } catch (error) {
    // Already logged, and not counted by the breaker, where it was thrown.
    if (isPostgresRetryLaterError(error)) {
      return rolledBackResponse(
        String((error as InstanceType<typeof Bun.SQL.PostgresError>).errno)
      );
    }

    throw error;
  }
}

/**
 * The form for everything that is not an HTTP handler — workers, scheduled
 * jobs, SSR page frontmatter, tenant resolvers, test fixtures. `fn`'s value
 * comes back as `T` and nothing else ever does: a refusal throws.
 *
 * Throwing is the correct shape for these callers, not a lesser one. A job
 * runner already classifies a thrown error as a retryable failure with
 * backoff, which is precisely what "the database is shedding load" should
 * mean; the alternative — a value the caller silently mistakes for an empty
 * result — is how a purge that ran zero times reports that it drained the
 * backlog.
 *
 * `IdempotencyRaceLostError` is re-thrown rather than converted. Idempotency
 * keys are a request-scoped concern; a caller that is not serving a request
 * has no use for the `409` and should see the original error.
 */
export async function withTenantOrThrow<T>(
  sql: Bun.SQL,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>,
  options?: WithTenantOptions
): Promise<T> {
  const outcome = await runTenantWork(sql, tenantId, fn, options);

  if (outcome.status === "ok") {
    return outcome.value;
  }

  if (outcome.cause.kind === "idempotency") {
    throw outcome.cause.error;
  }

  throw new DatabaseBusyError(
    outcome.cause.message,
    options?.workClass ?? "interactive",
    outcome.cause.retryAfterSeconds,
    outcome.response
  );
}

/** What a public, anonymous route learns about the tenant its path names. */
export type PublicTenantByCode = {
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  defaultLocale: string;
};

export type TenantByCodeOutcome<T> =
  | { status: "ok"; value: T }
  /**
   * No such `tenant_code`, or the tenant is not `active` — deliberately ONE
   * outcome (ADR-0009: never leak which). The transaction ends empty; `fn`
   * never ran.
   */
  | { status: "unknown_tenant" };

type PublicTenantRow = {
  id: string;
  tenant_code: string;
  tenant_name: string;
  default_locale: string;
};

/**
 * Issue #1632 — resolve the tenant a public route's path names AND open its
 * tenant transaction in ONE transaction, instead of an autocommit lookup on a
 * pool connection followed by a second `withTenantOrThrow` transaction.
 *
 * What it replaces, per public page view:
 *
 *   1. `resolvePublicTenantByCode(sql, code)` — a query on its own pool
 *      checkout, OUTSIDE the work-class gate and the circuit breaker;
 *   2. `withTenantOrThrow(sql, tenantId, fn)` — BEGIN, `SET LOCAL`, work, COMMIT.
 *
 * Here the lookup is the first statement of the same transaction and binds the
 * tenant context in the very same statement (`set_config(..., true)` is the
 * function form of `SET LOCAL`: transaction-local, identical GUC, identical
 * value), so by the time `fn` runs the context is EXACTLY what
 * `withTenantOrThrow` would have left — `fn` observes no difference. Nothing
 * tenant-scoped is read before that statement, and `awcms_tenants` is RLS-free
 * by design (ADR-0003; see `public-tenant-resolver.ts`), so the lookup needs no
 * context to run.
 *
 * Same gate, same breaker, same `DatabaseBusyError` refusals as
 * `withTenantOrThrow`; the lookup is now inside them, which is the correct
 * place for a query that holds a connection.
 *
 * Trade-off, stated rather than hidden: an UNKNOWN tenant code now opens (and
 * ends) a transaction holding an `interactive` slot for the length of one
 * indexed lookup, where it used to cost an ungated autocommit query. The edge
 * cache absorbs repeated probes of the same URL; the slot hold is the same
 * order as the lookup it replaces.
 */
export async function withTenantByCodeOrThrow<T>(
  sql: Bun.SQL,
  tenantCode: string,
  fn: (tx: Bun.TransactionSQL, tenant: PublicTenantByCode) => Promise<T>,
  options?: WithTenantOptions
): Promise<TenantByCodeOutcome<T>> {
  const outcome = await runGatedTransaction<TenantByCodeOutcome<T>>(
    sql,
    null,
    async (tx) => {
      const rows = (await tx`
        SELECT id, tenant_code, tenant_name, default_locale,
               set_config('app.current_tenant_id', id::text, true) AS bound
        FROM awcms_tenants
        WHERE tenant_code = ${tenantCode} AND status = 'active'
      `) as PublicTenantRow[];

      const row = rows[0];

      if (!row) {
        return { status: "unknown_tenant" };
      }

      await applyPgBouncerStatementTimeout(tx);

      return {
        status: "ok",
        value: await fn(tx, {
          tenantId: row.id,
          tenantCode: row.tenant_code,
          tenantName: row.tenant_name,
          defaultLocale: row.default_locale
        })
      };
    },
    options
  );

  if (outcome.status === "ok") {
    return outcome.value;
  }

  if (outcome.cause.kind === "idempotency") {
    throw outcome.cause.error;
  }

  throw new DatabaseBusyError(
    outcome.cause.message,
    options?.workClass ?? "interactive",
    outcome.cause.retryAfterSeconds,
    outcome.response
  );
}
