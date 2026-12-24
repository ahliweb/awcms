/**
 * Fail-closed guard: a worker connection must never go through PgBouncer
 * transaction pooling (Issue #1973, owner decision 2026-12-15).
 *
 * Why: `runJob` (`src/lib/jobs/job-runner.ts`) and `acquireAdvisoryLock`
 * (`src/lib/jobs/advisory-lock.ts`) hold a SESSION-level advisory lock
 * (`pg_try_advisory_lock`) on one reserved connection for the whole run. That
 * is only correct when the reserved client connection IS one PostgreSQL
 * backend session for its whole life. Behind PgBouncer in transaction mode a
 * statement can land on a different backend than the previous one, so the
 * lock can leak on one backend while the unlock goes to another: two runs of
 * the same job both pass (no mutual exclusion) or a stray lock makes every
 * later run skip. Both fail silently, so the only safe behavior is to refuse.
 *
 * Detection rule ("is the worker role in PgBouncer mode?"):
 *
 * `DATABASE_PGBOUNCER` is PROCESS-GLOBAL and `ops/run-job.sh` copies the web
 * container's environment into the job container, so the flag alone cannot
 * tell a web process from a worker process, and refusing on the flag alone
 * would also break the supported topology "web through PgBouncer, workers
 * direct". The rule therefore judges the connection the lock would actually
 * be taken on (the client's own host and port, so a dedicated-role job's URL
 * is judged too, not only `WORKER_DATABASE_URL`):
 *
 *  1. The client targets port 6432 (the PgBouncer default) or a host whose
 *     first label starts with `pgbouncer`: pooled, refuse.
 *  2. `client.ts` marked the pool as pooled
 *     (`pooled-client-registry.ts`; checked FIRST, so it holds even for an
 *     unreadable endpoint): the app pool under `DATABASE_PGBOUNCER=true` (the
 *     app-role jobs lock on it), or the shared worker pool, which found no
 *     `WORKER_DATABASE_URL` and fell back to the web connection while
 *     `DATABASE_PGBOUNCER=true` (`isPgBouncerMode()`). Refuse.
 *  3. Otherwise (a direct `WORKER_DATABASE_URL`, with or without the global
 *     flag): accept. The flag describes the web role, not this process.
 *
 * A web process never calls this, so web + PgBouncer is unaffected. A
 * PgBouncer on another port and host name cannot be seen by this rule, so
 * PgBouncer refuses it itself: `client.ts` opens such a connection as direct,
 * with `statement_timeout` at connect time, which PgBouncer does not accept
 * ({@link isPoolerRefusal}). Only a pooler that is told to ignore the parameter
 * lets it in; `database:pgbouncer:verify` checks for that.
 * `scripts/validate-env.ts` applies the same rule to an environment
 * (`workerPoolerViolationForEnv`); it opens no connection.
 *
 * Why the lock is NOT moved to a direct worker connection for the app-role
 * jobs: two of them (`omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`)
 * run with the worker connection string deliberately withheld
 * (`ops/run-job.sh`, `scripts/jobs-env-allowlist.ts`), and the third
 * (`hr-commission:intents:post`) never opens the worker client; the worker role
 * also lacks their grants and must not be widened. Under
 * `DATABASE_PGBOUNCER=true` these jobs therefore open
 * `getJobAppDatabaseClient()` (`client.ts`), which uses the direct app-role
 * `APP_DIRECT_DATABASE_URL` (Issue #2102). Without it they are refused until
 * the job process gets one; the refusal is loud and not_retryable, never a
 * silent lock.
 *
 * Messages name variables only, never a URL, host, or credential.
 */
import { isClientPooled } from "./pooled-client-registry";

/** Thrown when a worker would run a session advisory lock through PgBouncer. Classified `not_retryable` (a configuration error). */
export class WorkerPoolerModeError extends Error {
  constructor(reason: string) {
    super(
      `Refusing to run: ${reason}. Session-level advisory locks are unsafe behind PgBouncer transaction pooling (duplicate runs or orphaned locks). Give the worker its own direct PostgreSQL connection string (the web role may keep using PgBouncer); the variable and the rule are in docs/awcms/database-pooling.md.`
    );
    this.name = "WorkerPoolerModeError";
  }
}

/** `true` for the PgBouncer default port or a `pgbouncer*` first host label. */
export function looksLikePoolerEndpoint(host: string, port: string): boolean {
  return (
    port === "6432" || host.toLowerCase().split(".")[0]!.startsWith("pgbouncer")
  );
}

/** Same check on a connection string; unparseable values are not judged here (config validation reports those). */
export function looksLikePoolerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);

    return looksLikePoolerEndpoint(parsed.hostname, parsed.port);
  } catch {
    return false;
  }
}

/** `true` when PgBouncer refused a connection because it was opened as direct. PostgreSQL words an unknown parameter differently. */
export function isPoolerRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("unsupported startup parameter")
  );
}

/** The endpoint a `Bun.SQL` client connects to, or `null` when it cannot be read. */
function clientEndpoint(sql: Bun.SQL): { host: string; port: string } | null {
  const options = (sql as unknown as { options?: Record<string, unknown> })
    .options;
  const host = options?.hostname;
  const port = options?.port;

  return typeof host === "string"
    ? { host: host.toLowerCase(), port: String(port ?? "") }
    : null;
}

/** The reason this worker client is pooled, or `null` when it is direct. See the module comment for the rule. */
export function workerPoolerViolation(sql: Bun.SQL): string | null {
  // The mark first: it must hold even when the endpoint cannot be read.
  if (isClientPooled(sql)) {
    return "DATABASE_PGBOUNCER=true and the job's connection is the pooled web connection (the worker has no direct connection string, or an app-role job has no APP_DIRECT_DATABASE_URL)";
  }

  const endpoint = clientEndpoint(sql);

  if (endpoint && looksLikePoolerEndpoint(endpoint.host, endpoint.port)) {
    return "the job's connection targets a PgBouncer endpoint (port 6432 or a pgbouncer host)";
  }

  return null;
}

/** Throws {@link WorkerPoolerModeError} when {@link workerPoolerViolation} finds one. */
export function assertWorkerConnectionNotPooled(sql: Bun.SQL): void {
  const reason = workerPoolerViolation(sql);

  if (reason) {
    throw new WorkerPoolerModeError(reason);
  }
}
