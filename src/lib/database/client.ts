import { markClientPooled, setDirectProbe } from "./pooled-client-registry";
import { log } from "../logging/logger";

export type ClientKind = "app" | "worker" | "setup";

const sharedClients = new Map<ClientKind, Bun.SQL>();

/**
 * Direct app-role pool of the three scheduled `runJob` jobs that run as
 * `awcms_app` (Issue #2102). Not a client kind (no pool-size override, no
 * capacity class); the web process never opens it.
 */
let directAppClient: Bun.SQL | undefined;

const DEFAULT_POOL_MAX = 20;
const DEFAULT_STATEMENT_TIMEOUT_MS = 15000;

/**
 * Pool ceiling of a SCHEDULED JOB process (Issue #1733). Every cron line starts
 * its own process with its own pool, and the jobs inherit the web container's
 * `DATABASE_POOL_MAX` (default 20), so ~24 jobs starting in the same minute could
 * claim 480 connections against `max_connections = 100`. `ops/run-job.sh` sets
 * this variable (only for the job container, never for the web server), and
 * `resolvePoolMaxForKind` then returns `min(configured, this)`.
 *
 * The floor is 2, not 1: the job runner reserves one connection to hold its
 * advisory lock (`src/lib/jobs/advisory-lock.ts`), and a pool of 1 would leave
 * the handler's own first query waiting forever. A value below the floor, or a
 * malformed one, is ignored (falls back to the uncapped behaviour) rather than
 * deadlocking a job; `scripts/jobs-crontab.ts` reports the budget.
 */
export const JOB_POOL_MAX_ENV_VAR = "AWCMS_JOB_POOL_MAX";
export const MIN_JOB_POOL_MAX = 2;
export const DEFAULT_JOB_POOL_MAX = 3;

/** Per-kind override env var name — `null` for `"app"`, which keeps using the original, unprefixed `DATABASE_POOL_MAX` for backward compatibility (Issue #683 named the app role's connection string `DATABASE_URL`, not `APP_DATABASE_URL`, for the same reason). */
const POOL_MAX_OVERRIDE_ENV_VAR: Record<ClientKind, string | null> = {
  app: null,
  worker: "DATABASE_POOL_MAX_WORKER",
  setup: "DATABASE_POOL_MAX_SETUP"
};

/**
 * Issue #743 (epic #738, platform-evolution) — resolves the effective pool
 * `max` for one named client kind, so the capacity calculator
 * (`src/lib/database/capacity-config.ts`) can read EXACTLY the number
 * `buildClient` below actually configures, never a shadow copy that could
 * drift from it. `worker`/`setup` each fall back to the shared
 * `DATABASE_POOL_MAX` when their own override var is unset or invalid —
 * this preserves the exact pre-#743 behavior (every kind used the same
 * `DATABASE_POOL_MAX` number) for every deployment that has not opted into
 * per-kind sizing. Tries, in order: the kind's own override var (if
 * defined AND valid) -> `DATABASE_POOL_MAX` (if valid) -> the hardcoded
 * `DEFAULT_POOL_MAX` — an INVALID override (non-finite/non-positive/
 * non-integer) falls through to the next tier rather than jumping straight
 * to the hardcoded default, so a malformed `DATABASE_POOL_MAX_WORKER`
 * doesn't discard an otherwise-valid, deliberately-set `DATABASE_POOL_MAX`.
 * Never throws — a malformed override must never prevent the process from
 * starting; `bun run config:validate`/`database:capacity:check` are where
 * operators are told about a bad value, not the pool constructor.
 */
export function resolvePoolMaxForKind(
  kind: ClientKind,
  env: Record<string, string | undefined> = process.env
): number {
  const overrideVar = POOL_MAX_OVERRIDE_ENV_VAR[kind];
  const candidates = [
    overrideVar ? env[overrideVar] : undefined,
    env.DATABASE_POOL_MAX
  ];
  let resolved = DEFAULT_POOL_MAX;

  for (const candidate of candidates) {
    if (candidate === undefined) {
      continue;
    }

    const parsed = Number(candidate);

    if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0) {
      resolved = parsed;
      break;
    }
  }

  const jobCap = parseJobPoolCap(env[JOB_POOL_MAX_ENV_VAR]);

  return jobCap === undefined ? resolved : Math.min(resolved, jobCap);
}

/** The job pool ceiling, or `undefined` when unset, malformed or below `MIN_JOB_POOL_MAX`. */
export function parseJobPoolCap(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }

  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= MIN_JOB_POOL_MAX
    ? parsed
    : undefined;
}

/**
 * Issue 10.2 pool config. `Bun.SQL` itself only understands a flat
 * connection pool (`max`); it has no notion of "work class" — that
 * concurrency gate lives in `work-class.ts` and sits in front of this
 * client. This module only wires:
 *
 * - `max` — pool size, from `DATABASE_POOL_MAX` (doc 16 §Connection pooling),
 *   optionally overridden per kind (`resolvePoolMaxForKind` above, Issue
 *   #743) via `DATABASE_POOL_MAX_WORKER`/`DATABASE_POOL_MAX_SETUP`.
 * - `prepare` — disabled when `DATABASE_PGBOUNCER=true`, since automatic
 *   prepared statements are unsafe/ineffective behind PgBouncer transaction
 *   mode (doc 16, `docs/awcms/database-pooling.md`).
 * - `connection.statement_timeout` — sets the session-level
 *   `statement_timeout` GUC on every new pooled connection. NOTE: per
 *   `node_modules/bun-types/sql.d.ts`, `onconnect` on `Bun.SQL.Options` is
 *   typed `(err: Error | null) => void` — it only reports connect
 *   success/failure, it does not hand back a client to run SQL against (the
 *   `onconnect: (client) => ...` shown in that same file's own JSDoc example
 *   is inconsistent with the actual signature). The documented, type-correct
 *   way to apply a per-connection session GUC like `statement_timeout` is
 *   the `connection` option ("Postgres client runtime configuration
 *   options", see postgresql.org/docs/current/runtime-config-client.html),
 *   which Bun applies to every pooled connection at connect time. `onconnect`
 *   is still used below, only to log connection failures.
 */
/**
 * `true` when the app talks to PostgreSQL through PgBouncer in transaction
 * mode (`DATABASE_PGBOUNCER=true`, Issue #1286).
 */
export function isPgBouncerMode(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.DATABASE_PGBOUNCER === "true";
}

/** The effective `statement_timeout` in milliseconds (`DATABASE_STATEMENT_TIMEOUT_MS`, default 15000; invalid values fall back to the default). */
export function resolveStatementTimeoutMs(
  env: Record<string, string | undefined> = process.env
): number {
  const parsed = Number(
    env.DATABASE_STATEMENT_TIMEOUT_MS ?? DEFAULT_STATEMENT_TIMEOUT_MS
  );

  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_STATEMENT_TIMEOUT_MS;
}

function buildClient(databaseUrl: string, kind: ClientKind): Bun.SQL {
  const poolMax = resolvePoolMaxForKind(kind);
  const usePgBouncer = isPgBouncerMode();

  // Issue #1286: PgBouncer rejects an unknown startup parameter
  // ("unsupported startup parameter: statement_timeout", verified against
  // PgBouncer 1.25 and 1.26), so under `DATABASE_PGBOUNCER=true` it is NOT sent
  // at connect time. `withTenant` applies it per transaction instead
  // (`SET LOCAL statement_timeout`), and the runbook recommends a role-level
  // `ALTER ROLE ... SET statement_timeout` for queries outside a transaction.
  const asDirect = {
    connection: { statement_timeout: resolveStatementTimeoutMs() }
  };
  const client = new Bun.SQL(databaseUrl, {
    max: poolMax,
    prepare: !usePgBouncer,
    ...(usePgBouncer ? {} : asDirect),
    onconnect: (err) => {
      if (err) {
        log("error", "database.connection.failed", {
          moduleKey: "database-connectivity",
          clientKind: kind,
          error: err.message
        });
      }
    }
  });

  // Issue #1973: the same refusal tells a job that takes a lock whether
  // PgBouncer listens at an address that says nothing.
  if (usePgBouncer) {
    setDirectProbe(
      client,
      () => new Bun.SQL(databaseUrl, { max: 1, ...asDirect })
    );
  }

  return client;
}

/**
 * One connection-string variable, or `undefined` when it is not CONFIGURED.
 *
 * Blank counts as unset, and the distinction is not academic. The fallback
 * above was written as `process.env[name] ?? process.env.DATABASE_URL`, and
 * `??` only falls back on null/undefined — so `WORKER_DATABASE_URL=""` is
 * "present" and shadows the fallback entirely. What the operator then sees is
 *
 *     WORKER_DATABASE_URL (or DATABASE_URL as a fallback) is required
 *
 * while `DATABASE_URL` is set and correct: an error that names the fallback it
 * just refused to use. A blank value is what you get from a compose file with
 * `WORKER_DATABASE_URL:` and nothing after it, from a PaaS UI row saved empty,
 * and from `export A=1 B=$A` (where `$A` expands before `A` is assigned) — none
 * of which look like "unset" to the person who wrote them.
 *
 * Trimmed, because a variable holding only whitespace is the same mistake with
 * an invisible cause: `new Bun.SQL(" ")` fails somewhere far from here.
 */
export function readConfiguredUrl(name: string): string | undefined {
  const raw = process.env[name];

  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the connection string for one named client kind.
 *
 * ROLE MAPPING — what this repo actually ships (Issues #141, #160, #163;
 * `tests/db-role-separation-migration.test.ts` fails if any migration path
 * cited here stops existing):
 *
 * - `app` -> `DATABASE_URL` -> role `awcms_app`, created by
 *   `sql/019_awcms_db_role_separation.sql` (NOLOGIN + passwordless there;
 *   deployment activates LOGIN + a secret and points `DATABASE_URL` at it —
 *   doc 18 §Model role database). Not superuser, not BYPASSRLS, not the
 *   tables' owner, so RLS is genuinely enforced against it, with a
 *   fail-closed default `app.current_tenant_id` GUC as the backstop. Its
 *   blanket DML on the RLS-free global tables was narrowed by
 *   `sql/021_awcms_db_role_grants_narrow.sql` (Issue #160): it can no longer
 *   DELETE `awcms_tenants`, DELETE `awcms_schema_migrations`, or write
 *   `awcms_permissions`.
 * - `worker` -> `WORKER_DATABASE_URL` -> role `awcms_worker`, `setup` ->
 *   `SETUP_DATABASE_URL` -> role `awcms_setup`, both created by
 *   `sql/022_awcms_db_worker_setup_roles.sql` (Issue #163 — the second half
 *   of the mini-045 role split; the first half was sql/021's `awcms_app`
 *   narrowing). Each holds ONLY the per-write-path grants its scripts use:
 *   `awcms_worker` for the seven unattended cron jobs (audit purge, object/
 *   email/domain-event/workflow/reporting dispatch), `awcms_setup` for the
 *   one-time `POST /api/v1/setup/initialize` bootstrap. Like `awcms_app`,
 *   both ship NOLOGIN + passwordless; a deployment OPTS IN by activating
 *   LOGIN and pointing the URL at the role.
 *   OPT-IN, NOT breaking: when `WORKER_DATABASE_URL`/`SETUP_DATABASE_URL` are
 *   unset, both fall back to `DATABASE_URL` (the `awcms_app` connection) —
 *   the supported default, so a deployment that manages one connection string
 *   keeps working unchanged and the roles simply sit unused. The isolation
 *   benefit is real only once an operator configures the dedicated URL (see
 *   sql/022's header for the uneven-by-design trade-off this implies for
 *   `awcms_tenants`/`awcms_setup_state` under the setup-fallback path).
 *
 * Each kind gets its OWN lazily-created, memoized `Bun.SQL` pool — never
 * shared across kinds, even when they resolve to the same URL by fallback
 * (simpler than trying to dedupe pools by URL, and pool-per-kind is cheap:
 * `Bun.SQL` pools are lazy, an unused one opens zero connections). So the
 * seams give per-kind pool sizing (`resolvePoolMaxForKind`) AND, when opted
 * in, real least-privilege role isolation — keeping a slow background job
 * from exhausting the pool serving HTTP requests either way.
 */
function getNamedDatabaseClient(kind: ClientKind): Bun.SQL {
  const existing = sharedClients.get(kind);

  if (existing) {
    return existing;
  }

  const envVarName =
    kind === "app"
      ? "DATABASE_URL"
      : kind === "worker"
        ? "WORKER_DATABASE_URL"
        : "SETUP_DATABASE_URL";
  const ownUrl = readConfiguredUrl(envVarName);
  const databaseUrl = ownUrl ?? readConfiguredUrl("DATABASE_URL");

  if (!databaseUrl) {
    throw new Error(
      `${envVarName} (or DATABASE_URL as a fallback) is required to connect to the database.`
    );
  }

  const client = buildClient(databaseUrl, kind);

  // Issue #1973: a worker without its own URL falls back to the web
  // connection, which under `DATABASE_PGBOUNCER=true` is pooled. Record that so
  // `runJob` can refuse (`worker-pooler-guard.ts`); a worker with its own
  // direct `WORKER_DATABASE_URL` is NOT marked, whatever the global flag says.
  //
  // The APP client is marked too: three scheduled `runJob` jobs are app-role by
  // ADR (`hr-commission:intents:post`, `omnichannel-inbox:sla`,
  // `channel-accounts:oauth-state:sweep`) and take their lock on it. Under
  // `DATABASE_PGBOUNCER=true` it is pooled by definition, wherever the pooler
  // listens (the host/port heuristic cannot see a non-default endpoint).
  if (isPgBouncerMode() && (kind === "app" || (kind === "worker" && !ownUrl))) {
    markClientPooled(client);
  }

  sharedClients.set(kind, client);
  return client;
}

/**
 * Close every pool this process opened (graceful shutdown, Issue #1505).
 * Idempotent and best-effort: a pool that fails to close is reported to the
 * caller as one aggregate error AFTER every other pool was attempted, and the
 * memo is cleared first so a later call cannot double-close.
 */
export async function closeDatabaseClients(): Promise<void> {
  const counts = await Promise.all(
    [...poolClosers()].map((closeOwn) => closeOwn())
  );
  const failed = counts.reduce((total, count) => total + count, 0);

  if (failed > 0) {
    throw new Error(`${failed} database pool(s) failed to close`);
  }
}

/** Closes the pools of this copy of the module; answers how many failed. */
async function closeOwnPools(): Promise<number> {
  const clients = [...sharedClients.values()];

  if (directAppClient) clients.push(directAppClient);

  sharedClients.clear();
  directAppClient = undefined;

  const results = await Promise.allSettled(
    clients.map((client) => client.close())
  );
  return results.filter((r) => r.status === "rejected").length;
}

/**
 * One closer per copy of this module, on `globalThis` under a `Symbol.for` key:
 * the server entry and the application are two bundles, and the entry has to
 * close on drain what the application opened.
 */
function poolClosers(): Set<() => Promise<number>> {
  const key = Symbol.for("awcms.database.poolClosers");
  const holder = globalThis as typeof globalThis & {
    [key: symbol]: Set<() => Promise<number>> | undefined;
  };

  return (holder[key] ??= new Set());
}

poolClosers().add(closeOwnPools);

/** The "web runtime" connection (role `awcms_app`, `sql/019`) — every ordinary HTTP request. */
export function getDatabaseClient(): Bun.SQL {
  return getNamedDatabaseClient("app");
}

/**
 * The app-role connection for the scheduled `runJob` jobs that run as
 * `awcms_app` by ADR (`hr-commission:intents:post`, `omnichannel-inbox:sla`,
 * `channel-accounts:oauth-state:sweep`; Issue #2102). Their advisory lock is
 * session-level and unsafe behind PgBouncer transaction pooling
 * (`worker-pooler-guard.ts`), so under `DATABASE_PGBOUNCER=true` they need a
 * DIRECT app-role connection string. Each script passes the value of
 * `APP_DIRECT_DATABASE_URL` itself (the same login as `DATABASE_URL`, reached
 * without the pooler); the variable is a credential granted to exactly these
 * three jobs (`CENTRAL_JOB_SCOPED`, `scripts/jobs-env-allowlist.ts`), which is
 * why the read is in their entrypoints and not in this widely imported file.
 *
 * - without `DATABASE_PGBOUNCER=true` this is exactly {@link getDatabaseClient}
 *   and `directUrl` is ignored;
 * - with it and a non-blank `directUrl`, a separate direct pool is returned. It
 *   is NOT marked pooled, but the guard still judges its endpoint, so a URL on
 *   port 6432 or a `pgbouncer*` host is refused;
 * - with it and no `directUrl`, the pooled app client is returned and `runJob`
 *   refuses it (fail closed, never a silent lock).
 *
 * The URL is never logged or put in an error message. The web process uses
 * {@link getDatabaseClient}.
 */
export function getJobAppDatabaseClient(directUrl?: string): Bun.SQL {
  const trimmed = directUrl?.trim();

  if (!isPgBouncerMode() || !trimmed) {
    return getNamedDatabaseClient("app");
  }

  directAppClient ??= buildClient(trimmed, "app");

  return directAppClient;
}

/** The "background worker" connection — the unattended cron-style scripts with no corresponding web endpoint (ground truth = `grep -rl getWorkerDatabaseClient scripts/`; see `src/lib/database/work-class-registry.ts`'s `JOB_WORK_CLASS_REGISTRY` for the current list). Its own pool; maps to the least-privilege `awcms_worker` role (`sql/022`) when `WORKER_DATABASE_URL` points at it, else falls back to `DATABASE_URL` (`awcms_app`) — opt-in, see the mapping note above. */
export function getWorkerDatabaseClient(): Bun.SQL {
  return getNamedDatabaseClient("worker");
}

/** The "bootstrap/setup" connection — used ONLY by `tenant-admin/application/platform-bootstrap.ts`'s one-time setup wizard. Its own pool; maps to the least-privilege `awcms_setup` role (`sql/022`) when `SETUP_DATABASE_URL` points at it, else falls back to `DATABASE_URL` (`awcms_app`) — opt-in, see the mapping note above. */
export function getSetupDatabaseClient(): Bun.SQL {
  return getNamedDatabaseClient("setup");
}

/**
 * A pool configured exactly like the named clients above, for a dedicated
 * per-job role whose connection string lives in its own module (so that only
 * the job that needs that role's URL reaches the code reading it). First user:
 * `telegram-engagement-dispatch-client.ts` (Issue #1156), then
 * `social-publishing-dispatch-client.ts` (Issue #1146).
 */
export function buildDedicatedRoleClient(databaseUrl: string): Bun.SQL {
  return buildClient(databaseUrl, "worker");
}

/**
 * The start-up check of a dedicated-role job (the #1271 audit, L2): the server
 * must say this connection IS `roleName` in BOTH senses. `current_user` alone
 * is not enough: another login that is a member of the role could connect and
 * `SET ROLE` to it, keeping its own login next to the job's key ring. So
 * `session_user` (the login itself) must be the role too, and the role must
 * not be SUPERUSER or BYPASSRLS. The message names roles only, never a
 * connection string.
 *
 * The #1145 credential-path review, MEDIUM-2: the role must also be a member
 * of NO other role. `GRANT awcms_app TO <role> WITH INHERIT FALSE, SET TRUE`
 * left every grant check (`has_table_privilege` does not follow a NOINHERIT
 * membership) and the session/current-user test above passing, after which a
 * single `SET LOCAL ROLE awcms_app` in the job's own session read every
 * tenant's secrets, WhatsApp included. A membership of any kind (inherited or
 * not, SET or not, a predefined `pg_*` role such as `pg_read_all_data`
 * included) is refused at start; `security:readiness` checks the same, and the
 * role's own members, for both dedicated roles.
 */
export async function assertConnectedAsDedicatedRole(
  sql: Bun.SQL,
  roleName: string,
  jobName: string
): Promise<void> {
  const rows = (await sql`
    SELECT current_user AS name, session_user AS login,
           r.rolsuper AS superuser, r.rolbypassrls AS bypass,
           ARRAY(
             SELECT pg_get_userbyid(m.roleid)::text
             FROM pg_auth_members m
             WHERE m.member = r.oid
             ORDER BY 1
           ) AS member_of
    FROM pg_roles r
    WHERE r.rolname = current_user
  `) as {
    name: string;
    login: string;
    superuser: boolean;
    bypass: boolean;
    member_of: string[];
  }[];
  const who = rows[0];
  const memberOf = who?.member_of ?? [];

  if (
    !who ||
    who.name !== roleName ||
    who.login !== roleName ||
    who.superuser ||
    who.bypass ||
    memberOf.length > 0
  ) {
    throw new Error(
      `${jobName} must log in as ${roleName} (session and current user, non-superuser, no BYPASSRLS, a member of no other role); connected as ${who?.login ?? "unknown"}${who && who.login !== who.name ? ` acting as ${who.name}` : ""}${who?.superuser ? " (SUPERUSER)" : ""}${who?.bypass ? " (BYPASSRLS)" : ""}${memberOf.length > 0 ? ` (a member of ${memberOf.join(", ")})` : ""}.`
    );
  }
}
