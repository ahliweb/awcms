/**
 * Integration-test harness — real PostgreSQL, real migrations, real route
 * handlers (Issue #154).
 *
 * WHY THIS EXISTS. Every other file under `tests/` is a pure-unit test or a
 * migration-shape assertion; the handful that reach a database
 * (`workflow-approval-concurrency`, `reporting-projection-rebuild-lock`,
 * `office-directory-postgres`, `security-readiness-rls`) each open their OWN
 * `new Bun.SQL(DATABASE_URL)` connection. Nothing has ever proved that an
 * endpoint's real wiring (auth -> ABAC -> module-enabled -> transaction ->
 * RLS -> response envelope) holds, and — critically — nothing has ever proved
 * that RLS is ENFORCED rather than merely declared.
 *
 * ------------------------------------------------------------------------
 * TWO DATABASES, AND WHY (this is the load-bearing design decision)
 * ------------------------------------------------------------------------
 * `bun test` runs every file in ONE process, and `src/lib/database/client.ts`
 * memoizes ONE `Bun.SQL` pool per client kind for that whole process, with no
 * eviction API. So `getDatabaseClient()` is pinned to whatever database it is
 * FIRST called against — in a full suite, that is `DATABASE_URL` (some earlier
 * file's route invocation memoizes it), and this harness cannot repoint it.
 * A naive "repoint `process.env.DATABASE_URL` at a throwaway database and hope
 * `getDatabaseClient()` picks it up" — which awcms-mini's harness does — is
 * therefore UNSOUND here and produced real cross-database split-brain (the
 * worker writing to database A while the seed went to database B). This
 * harness never mutates `process.env` and never assumes it owns the memoized
 * pool.
 *
 * Instead it exposes TWO clearly separated worlds:
 *
 * 1. THE EPHEMERAL DATABASE (`awcms_it_<pid>`) — built here from the supplied
 *    superuser `DATABASE_URL`, with a purpose-built NON-SUPERUSER owner role
 *    that RUNS the migrations (so it owns every table) and is then demoted,
 *    plus migration 019's least-privilege `awcms_app` activated. Reached ONLY
 *    through DEDICATED connections this harness owns
 *    (`getAdminSql`/`getOwnerSql`/`getAppRoleSql`/`getRuntimeSql`), never
 *    through `getDatabaseClient()`. This is where RLS/`FORCE` can actually be
 *    observed, because the connection is genuinely a non-superuser table
 *    owner (or the non-owner `awcms_app`). Tests that drive functions
 *    directly (passing `sql` in) live here: `db-role-separation`,
 *    `reporting-projections`.
 *
 * 2. THE HANDLER DATABASE — whatever `getDatabaseClient()` resolves to (i.e.
 *    the migrated `DATABASE_URL` database in CI). Route handlers call
 *    `getDatabaseClient()`/`getSetupDatabaseClient()` INTERNALLY, so a test
 *    that drives real HTTP handlers (`module-tenant-lifecycle`) has no choice
 *    but to run there. It seeds/reads/truncates through `getHandlerAdminSql()`
 *    — a superuser connection to THAT SAME database, discovered at runtime —
 *    so seed and handler never diverge. Its assertions are application-logic
 *    invariants (MODULE_DISABLED wiring, tenant-scoped session lookup, audit)
 *    that hold under any role; RLS ENFORCEMENT is proved rigorously in world
 *    1, not re-litigated here.
 *
 * ------------------------------------------------------------------------
 * MIGRATIONS RUN AS A SUPERUSER OWNER, WHICH IS THEN DEMOTED
 * ------------------------------------------------------------------------
 * The ephemeral owner is created `SUPERUSER`, runs `bun scripts/db-migrate.ts`
 * (the real runner operators use, as a subprocess — never a reimplemented
 * apply loop), and is only THEN `ALTER`ed to `NOSUPERUSER NOBYPASSRLS`. Not
 * harness convenience: migration 019 contains
 * `ALTER ROLE awcms_app SET app.current_tenant_id = '<all-zero uuid>'`, and
 * `ALTER ROLE ... SET` of a CUSTOMIZED (placeholder) GUC requires SUPERUSER —
 * `CREATEROLE` is not enough (`permission denied to set parameter
 * "app.current_tenant_id"`). Demoting afterwards leaves a non-superuser role
 * that genuinely owns the schema, the only way to observe `FORCE` at work.
 *
 * ------------------------------------------------------------------------
 * GATING — `DATABASE_URL`, deliberately, and nothing else
 * ------------------------------------------------------------------------
 * `ci.yml`'s `quality` job runs `bun test` with NO Postgres service and no
 * `DATABASE_URL`, so `integrationEnabled` is false there and every suite
 * skips cleanly. Two pipelines DO provide a `postgres:18.7` service, set
 * `DATABASE_URL`, and migrate before executing this suite for real:
 * `ci.yml`'s dedicated `integration-tests` job (`bun test tests/integration/`
 * — scoped to exactly these 4 harness-based files, added alongside this
 * harness) and `release.yml`'s `validate` job (a separate, identically-scoped
 * step after `bun run check`). Gating on a bespoke variable of our own would
 * mean these tests run in NO pipeline while looking like coverage; that exact
 * mistake has already been made once in this repo (424 lines of inert
 * concurrency tests, PR #157). Do not "improve" this gate.
 *
 * The older, independent `*-postgres.test.ts`/concurrency files elsewhere
 * under `tests/` (each opening their own ad-hoc `DATABASE_URL` connection —
 * `office-directory-postgres`, `workflow-approval-concurrency`,
 * `keyset-pagination-precision-postgres`, `security-readiness-rls`,
 * `audit-log-purge`, `reporting-projection-rebuild-lock`) gate on the SAME
 * `DATABASE_URL` variable but were never designed to run concurrently against
 * one shared, already-migrated database in a single `bun test` process —
 * verified empirically (a bare `bun test` against a migrated DB collides, 26
 * failures). Neither pipeline runs a bare `bun test` against a migrated
 * database for that reason; both scope to `tests/integration/` explicitly.
 *
 * ------------------------------------------------------------------------
 * LIFECYCLE — one template per process, one copy of it per file
 * ------------------------------------------------------------------------
 * World-1 files call `setupIntegrationDatabase()` in `beforeAll` and
 * `teardownIntegrationDatabase()` in `afterAll` (ref-counted: the first
 * provisions the database, the last drops it). The migrations run once per
 * process, into a template database; each file's database is a copy of it. The
 * database/role names are `<pid>`-suffixed and STABLE per process —
 * load-bearing, because a later file in the same process re-acquires and a
 * `Bun.SQL` pool transparently reconnects after `DROP DATABASE ... WITH (FORCE)`
 * + `CREATE DATABASE` of the same name (verified empirically). `awcms_app` is cluster-scoped and created
 * by the real migration, so it is only de-LOGIN'd on teardown, never dropped.
 *
 * `bun test` fires neither `process.on("exit")` nor `"beforeExit"` (verified),
 * so `afterAll` is the only teardown hook — hence the ref-count, and hence the
 * template and the owner role (without its LOGIN) outlive the process. The next
 * process on the same cluster removes them.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { APIContext, APIRoute } from "astro";

import { answerUnstorableText } from "../../src/lib/security/request-body-limit";
import {
  getDatabaseClient,
  getSetupDatabaseClient
} from "../../src/lib/database/client";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { resetWorkClassGatesForTests } from "../../src/lib/database/work-class";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import {
  resolvePublicFormForRoute,
  solvePublicFormChallengeForTests
} from "../../src/lib/security/public-form-challenge";
import { installExtensionPointSource } from "../../src/modules/_shared/extension-point-source";
import { listModules } from "../../src/modules";
import {
  isAnonymizeRequest,
  prepareErasureSession,
  RAW_SESSION_HEADER
} from "./erasure-session";
import type { ModuleHarnessRequestHook } from "../../src/modules/_shared/module-contract";
import {
  applyRequestHooks,
  type RegisteredHarnessHook
} from "./harness-request-hooks";

// Every harness-based suite is a composition root of its own process (ADR-0164).
installExtensionPointSource(listModules);

/**
 * Captured at module load. The privileged/admin connection string the CI
 * service (or a developer's scratch container) handed us. This harness treats
 * it purely as an admin channel and NEVER mutates `process.env.DATABASE_URL`
 * from it — see the header for why env mutation is unsound in a shared-process
 * suite.
 */
const ADMIN_DATABASE_URL = process.env.DATABASE_URL ?? "";

/**
 * Every suite gates itself with
 * `const suite = integrationEnabled ? describe : describe.skip;`
 * so a machine without a database skips cleanly instead of failing.
 */
export const integrationEnabled = ADMIN_DATABASE_URL.length > 0;

/**
 * Non-secret fixture passwords. Both roles live only inside a throwaway
 * database on a throwaway cluster; neither is a deployment credential.
 */
const OWNER_ROLE_PASSWORD = "integration_owner_role_password";
const APP_ROLE_PASSWORD = "integration_app_role_password";
const WORKER_ROLE_PASSWORD = "integration_worker_role_password";

const SUFFIX = String(process.pid);
const EPHEMERAL_DATABASE = `awcms_it_${SUFFIX}`;
const TEMPLATE_DATABASE = `awcms_it_template_${SUFFIX}`;
const OWNER_ROLE = `awcms_it_owner_${SUFFIX}`;

/**
 * The least-privilege runtime role created by migration 019 (Issue #141).
 * Unlike the database and the owner role, this one is NOT ephemeral: Postgres
 * roles are CLUSTER-scoped, so this is the real, shared role the real
 * migration creates. `activateAppRole()` only flips it to `LOGIN` with a
 * fixture password (mirroring what a deployment does with a real secret);
 * teardown puts it back to `NOLOGIN`.
 */
export const APP_ROLE_NAME = "awcms_app";

/**
 * False when migration 019 has not created `awcms_app` (e.g. #141 reverted).
 * Suites that assert on the least-privilege role check this and skip with an
 * explanation rather than hard-failing; `getRuntimeSql()` falls back to the
 * OWNER role, which is still non-superuser, so every non-#141 assertion keeps
 * its meaning.
 */
export let appRoleActivated = false;

/**
 * The BACKGROUND-JOB role created by migration 022. Activated the same way and
 * for the same reason as `awcms_app`: cluster-scoped, shipped NOLOGIN because a
 * password is a secret, flipped to LOGIN with a fixture password here and put
 * back on teardown.
 *
 * A suite needs this whenever the property under test is a privilege the worker
 * must NOT have. `sql/142`'s narrow SECURITY DEFINER sweep is the first: the
 * whole design rests on `awcms_worker` holding EXECUTE on one function and no
 * UPDATE on `awcms_tenant_users`/`awcms_sessions`, and a source test cannot see
 * a GRANT.
 */
export const WORKER_ROLE_NAME = "awcms_worker";

/** False when migration 022 has not created `awcms_worker`; guard on it. */
export let workerRoleActivated = false;

function buildUrl(database: string, user?: string, password?: string): string {
  const url = new URL(ADMIN_DATABASE_URL);
  url.pathname = `/${database}`;

  if (user !== undefined) {
    url.username = user;
    url.password = password ?? "";
  }

  return url.toString();
}

/** Connection string of the ephemeral database, as the schema OWNER. */
function ownerUrl(): string {
  return buildUrl(EPHEMERAL_DATABASE, OWNER_ROLE, OWNER_ROLE_PASSWORD);
}

/**
 * For suites that need a SECOND database on the same cluster (the restore drill,
 * Issue #968): the fixture-password URL of `awcms_app` / the superuser for any
 * database name. Exported rather than re-derived so the fixture passwords stay
 * in one place.
 */
export function appRoleUrlForDatabase(database: string): string {
  return buildUrl(database, APP_ROLE_NAME, APP_ROLE_PASSWORD);
}

export function workerRoleUrlForDatabase(database: string): string {
  return buildUrl(database, WORKER_ROLE_NAME, WORKER_ROLE_PASSWORD);
}

export function adminUrlForDatabase(database: string): string {
  return buildUrl(database);
}

export const EPHEMERAL_DATABASE_NAME = EPHEMERAL_DATABASE;

/**
 * Sets (or, with `null`, removes) the outbound hold of the ephemeral database
 * (Issue #2437). `resetDatabase` does not remove it, so a suite that sets it
 * removes it again in `afterEach`.
 */
export async function setOutboundHold(since: string | null): Promise<void> {
  if (since !== null && !/^[0-9TZ:.a-z;=-]*$/.test(since)) {
    throw new Error("unexpected character in a hold value");
  }

  await getAdminSql().unsafe(
    since === null
      ? `ALTER DATABASE "${EPHEMERAL_DATABASE}" RESET awcms.outbound_hold`
      : `ALTER DATABASE "${EPHEMERAL_DATABASE}" SET awcms.outbound_hold = '${since}'`
  );
}

/** For a script that a test runs as the schema owner (no superuser). */
export function ownerDatabaseUrl(): string {
  return ownerUrl();
}

/**
 * Gives the schema owner the grant a deployment needs for the outbound hold, or
 * takes it back. Parameter grants are cluster wide, and a role that holds one
 * cannot be dropped, so revoke it again.
 */
export async function grantOutboundHoldToOwner(grant: boolean): Promise<void> {
  await getAdminSql().unsafe(
    grant
      ? `GRANT SET ON PARAMETER awcms.outbound_hold TO "${OWNER_ROLE}"`
      : `REVOKE SET ON PARAMETER awcms.outbound_hold FROM "${OWNER_ROLE}"`
  );
}

/** For a script that a test runs as the request role. */
export function appDatabaseUrl(): string {
  return appUrl();
}

/** Connection string of the ephemeral database, as least-privilege `awcms_app`. */
function appUrl(): string {
  return buildUrl(EPHEMERAL_DATABASE, APP_ROLE_NAME, APP_ROLE_PASSWORD);
}

/** Connection string of the ephemeral database, as background-job `awcms_worker`. */
function workerUrl(): string {
  return buildUrl(EPHEMERAL_DATABASE, WORKER_ROLE_NAME, WORKER_ROLE_PASSWORD);
}

/**
 * `postgres` rather than the admin database itself: `CREATE DATABASE` /
 * `DROP DATABASE` cannot run while connected to the target, and cannot run
 * inside a transaction block.
 */
let rootSql: Bun.SQL | undefined;
let adminSql: Bun.SQL | undefined;
let ownerSql: Bun.SQL | undefined;
let appRoleSql: Bun.SQL | undefined;
let workerRoleSql: Bun.SQL | undefined;
let handlerAdminSql: Bun.SQL | undefined;
let refCount = 0;
let setupPromise: Promise<void> | undefined;
let templatePromise: Promise<void> | undefined;

function getRootSql(): Bun.SQL {
  if (!rootSql) {
    rootSql = new Bun.SQL(buildUrl("postgres"), { max: 1 });
  }

  return rootSql;
}

// ===========================================================================
// WORLD 1 — the ephemeral database (dedicated connections, never the pool)
// ===========================================================================

/**
 * SUPERUSER connection to the EPHEMERAL database. Bypasses RLS by design —
 * the fixture-seeding/inspection channel (seeding a second tenant, reading
 * rows the runtime role must NOT be able to see, truncation). Never use it to
 * assert "the app can read X": that is what `getRuntimeSql()`/`getOwnerSql()`
 * are for.
 */
export function getAdminSql(): Bun.SQL {
  if (!adminSql) {
    adminSql = new Bun.SQL(buildUrl(EPHEMERAL_DATABASE), { max: 4 });
  }

  return adminSql;
}

/**
 * Re-scopes a channel account the way a defect or a compromised owner role
 * could: with the identity guard switched off inside ONE transaction. Since
 * #1215 the guard refuses a scope rewrite for EVERY role (sql/398), so a
 * scenario that needs "the scope changed after a child was registered" must
 * disable it here; production trigger stays untouched. `null` clears the scope.
 */
export async function rescopeChannelAccount(
  id: string,
  scope: { type: string; id: string } | null
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`ALTER TABLE awcms_channel_accounts DISABLE TRIGGER awcms_channel_accounts_identity_guard`;
    await tx`
      UPDATE awcms_channel_accounts
      SET business_scope_type = ${scope?.type ?? null},
          business_scope_id = ${scope?.id ?? null}
      WHERE id = ${id}
    `;
    await tx`ALTER TABLE awcms_channel_accounts ENABLE TRIGGER awcms_channel_accounts_identity_guard`;
  });
}

/**
 * The connection that OWNS every table — non-superuser, NOBYPASSRLS, and the
 * migration owner. The only posture in which `FORCE ROW LEVEL SECURITY`
 * (migration 017 / PR #139) is what stands between two tenants' rows, so every
 * FORCE assertion must use this.
 */
export function getOwnerSql(): Bun.SQL {
  if (!ownerSql) {
    ownerSql = new Bun.SQL(ownerUrl(), { max: 4 });
  }

  return ownerSql;
}

/**
 * A DEDICATED connection to the ephemeral database as the least-privilege
 * `awcms_app` role (migration 019). Only valid when `appRoleActivated`; callers
 * MUST guard on it. Unlike `getDatabaseClient()`, this is a private pool this
 * harness fully controls, so it is immune to whatever database the process-wide
 * memoized client pool happens to be pinned to.
 */
export function getAppRoleSql(): Bun.SQL {
  if (!appRoleActivated) {
    throw new Error(
      "getAppRoleSql() called but awcms_app is not activated — guard on appRoleActivated first."
    );
  }

  if (!appRoleSql) {
    appRoleSql = new Bun.SQL(appUrl(), { max: 4 });
  }

  return appRoleSql;
}

/**
 * A NEW pool of `max` connections to the ephemeral database as the runtime role
 * (`awcms_app`, else the non-superuser owner), for tests that must put MANY
 * transactions in flight at once. `getRuntimeSql()` holds 4 connections, so a
 * race of 20 contenders on it would run five at a time and prove nothing about
 * real concurrency. The CALLER owns the pool and must `close()` it.
 */
export function createRuntimePool(max: number): Bun.SQL {
  return new Bun.SQL(appRoleActivated ? appUrl() : ownerUrl(), { max });
}

/**
 * A DEDICATED connection to the ephemeral database as `awcms_worker`
 * (migration 022). Only valid when `workerRoleActivated`; callers MUST guard on
 * it. Use it to assert what a scheduled job CAN and — more often — CANNOT do:
 * the worker's grant list is a least-privilege claim, and a claim nothing
 * exercises is a comment.
 */
export function getWorkerRoleSql(): Bun.SQL {
  if (!workerRoleActivated) {
    throw new Error(
      "getWorkerRoleSql() called but awcms_worker is not activated — guard on workerRoleActivated first."
    );
  }

  if (!workerRoleSql) {
    workerRoleSql = new Bun.SQL(workerUrl(), { max: 2 });
  }

  return workerRoleSql;
}

/**
 * The least-privilege RUNTIME connection to the ephemeral database, for direct
 * function-level tests (e.g. the reporting worker, which takes its `sql` as an
 * argument). Resolves to `awcms_app` when migration 019 is present — the real
 * production runtime posture — and otherwise to the non-superuser OWNER. Both
 * are subject to RLS (the owner via `FORCE`, `awcms_app` by not owning the
 * tables), so an isolation assertion made through this connection is real
 * either way.
 */
export function getRuntimeSql(): Bun.SQL {
  return appRoleActivated ? getAppRoleSql() : getOwnerSql();
}

/** Whether a Postgres role exists — used to skip #141-dependent assertions. */
export async function roleExists(roleName: string): Promise<boolean> {
  const rows = (await getRootSql()`
    SELECT 1 FROM pg_roles WHERE rolname = ${roleName}
  `) as unknown[];

  return rows.length > 0;
}

/**
 * Runs the REAL migration runner (`bun scripts/db-migrate.ts`) on the template
 * database as the owner role, in a subprocess. The owner is still SUPERUSER at
 * this point; see the header for why (migration 019's `ALTER ROLE ... SET
 * app.current_tenant_id`).
 */
async function applyMigrationsAsOwner(): Promise<void> {
  const startedAt = Date.now();
  const proc = Bun.spawn(["bun", "scripts/db-migrate.ts"], {
    cwd: new URL("../..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      DATABASE_URL: buildUrl(TEMPLATE_DATABASE, OWNER_ROLE, OWNER_ROLE_PASSWORD)
    }
  });
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();

    throw new Error(
      describeMigrationFailure(exitCode, Date.now() - startedAt, stdout, stderr)
    );
  }
}

/**
 * Turns a non-zero `db:migrate` exit into a message that names the actual
 * cause.
 *
 * Exported and pure so `tests/integration-harness-diagnostics.test.ts` can pin
 * the SIGTERM branch without a database — the branch exists precisely because
 * it fires on a CI runner nobody is watching.
 */
export function describeMigrationFailure(
  exitCode: number,
  elapsedMs: number,
  stdout: string,
  stderr: string
): string {
  // 143 = 128 + SIGTERM. The migration did NOT fail — it was KILLED, and in
  // practice by exactly one thing: bun's per-hook timeout expiring while this
  // subprocess was still applying migrations inside `beforeAll`.
  //
  // Worth its own branch because the generic message sent a reader hunting for
  // a bug in `sql/` (observed on PR #259, run 30188228406: green on a re-run
  // with no code change). Naming the real cause on the first line is most of
  // the fix; the `--timeout` on the CI step is the rest.
  if (exitCode === 143) {
    return (
      `db:migrate was KILLED (SIGTERM) after ${elapsedMs}ms against the ephemeral ` +
      "integration database — it did NOT fail. Almost always bun's per-hook timeout " +
      "expiring during setupIntegrationDatabase(): that applies every file in `sql/` " +
      "to a fresh database inside `beforeAll`, and the cost grows with each migration " +
      "added. Raise `--timeout` on the step that runs tests/integration/ " +
      `(.github/workflows/{ci,release}.yml).\n${stdout}\n${stderr}`
    );
  }

  return (
    `db:migrate failed against the ephemeral integration database (exit ${exitCode}, ` +
    `${elapsedMs}ms).\n${stdout}\n${stderr}`
  );
}

async function dropEphemeralDatabase(): Promise<void> {
  const root = getRootSql();

  // `WITH (FORCE)` terminates backends still attached — including any this
  // harness's own dedicated pools are holding.
  await root.unsafe(
    `DROP DATABASE IF EXISTS "${EPHEMERAL_DATABASE}" WITH (FORCE)`
  );

  // `awcms_app` is cluster-scoped and created by the REAL migration, possibly
  // shared with other databases on this cluster (in `release.yml`, the primary
  // `awcms` database's own `db:migrate` step created it first). Never dropped —
  // only the LOGIN this harness granted is revoked, restoring migration 019's
  // shipped NOLOGIN state.
  if (await roleExists(APP_ROLE_NAME)) {
    await root.unsafe(`ALTER ROLE "${APP_ROLE_NAME}" NOLOGIN PASSWORD NULL`);
  }

  if (await roleExists(WORKER_ROLE_NAME)) {
    await root.unsafe(`ALTER ROLE "${WORKER_ROLE_NAME}" NOLOGIN PASSWORD NULL`);
  }

  // The owner role stays, because it owns the template, but nobody can log in.
  if (await roleExists(OWNER_ROLE)) {
    await root.unsafe(`ALTER ROLE "${OWNER_ROLE}" NOSUPERUSER NOLOGIN`);
  }

  appRoleActivated = false;
  workerRoleActivated = false;
}

/** Everything a harness process with this pid may have left on the cluster. */
async function dropLeftoversOf(pid: number): Promise<void> {
  const root = getRootSql();

  await root.unsafe(`DROP DATABASE IF EXISTS "awcms_it_${pid}" WITH (FORCE)`);
  await root.unsafe(
    `DROP DATABASE IF EXISTS "awcms_it_template_${pid}" WITH (FORCE)`
  );
  // After DROP DATABASE: a role cannot be dropped while it still owns objects.
  await root.unsafe(`DROP ROLE IF EXISTS "awcms_it_owner_${pid}"`);
}

/**
 * Migrates the database that every file's database is copied from. Applying all
 * migrations takes seconds and a copy a fraction of one, and a full suite needs
 * a new database hundreds of times (Issue #2227).
 *
 * An advisory lock tells other processes that a template is in use. It lives as
 * long as the root connection, which stays open until the process ends. Every
 * file takes it again, in case that connection was replaced.
 */
async function createTemplateDatabase(): Promise<void> {
  const root = getRootSql();
  const templates = (await root`
    SELECT substring(datname FROM '[0-9]+$')::int AS pid FROM pg_database
    WHERE datname ~ '^awcms_it_template_[0-9]+$'
  `) as { pid: number }[];

  for (const { pid } of templates) {
    const lock = (await root`
      SELECT pg_try_advisory_lock(hashtext('awcms_it'), ${pid}::int) AS free
    `) as { free: boolean }[];

    if (lock[0]!.free) {
      await dropLeftoversOf(pid);
      await root`SELECT pg_advisory_unlock(hashtext('awcms_it'), ${pid}::int)`;
    }
  }

  await dropLeftoversOf(process.pid);

  // SUPERUSER only for the migration run; demoted immediately after.
  await root.unsafe(
    `CREATE ROLE "${OWNER_ROLE}" LOGIN SUPERUSER PASSWORD '${OWNER_ROLE_PASSWORD}'`
  );
  await root.unsafe(
    `CREATE DATABASE "${TEMPLATE_DATABASE}" OWNER "${OWNER_ROLE}"`
  );
  await applyMigrationsAsOwner();
  await turnOffAutovacuum();
  await demoteOwnerRole();
}

/**
 * Autovacuum analyzes a table at a moment that no test chooses: while a test
 * holds a few rows, or during a bulk INSERT, when no row is committed yet. The
 * planner then expects few rows per tenant, a foreign key check may read a
 * whole tenant for every row, and a load of one minute takes ten (Issue #2227).
 * Without it, only the ANALYZE of a test changes what the planner knows.
 * The handler database (world 2) is no copy of the template and keeps it; the
 * benchmarks turn it on again.
 */
async function turnOffAutovacuum(): Promise<void> {
  const template = new Bun.SQL(
    buildUrl(TEMPLATE_DATABASE, OWNER_ROLE, OWNER_ROLE_PASSWORD),
    { max: 1 }
  );

  try {
    await setAutovacuum(template, false);
  } finally {
    await template.close();
  }
}

/**
 * Gives the tables of this file's database autovacuum back, as in production.
 * For the benchmarks: they run for minutes and measure with the statistics
 * that it keeps up to date.
 */
export async function turnOnAutovacuum(): Promise<void> {
  await setAutovacuum(getAdminSql(), true);
}

async function setAutovacuum(sql: Bun.SQL, enabled: boolean): Promise<void> {
  await sql.unsafe(`
    DO $$
    DECLARE name text;
    BEGIN
      FOR name IN
        SELECT oid::regclass FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      LOOP
        EXECUTE format('ALTER TABLE %s SET (autovacuum_enabled = ${enabled})', name);
      END LOOP;
    END
    $$
  `);
}

async function createEphemeralDatabase(): Promise<void> {
  await getRootSql()`
    SELECT pg_advisory_lock(hashtext('awcms_it'), ${process.pid}::int)
  `;
  templatePromise ??= createTemplateDatabase().catch((error) => {
    templatePromise = undefined; // the next file tries again
    throw error;
  });
  await templatePromise;
  // A file whose teardown failed may have left its database behind.
  await dropEphemeralDatabase();
  // FILE_COPY: a WAL-logged copy of all these small tables takes longer, both
  // to make and to drop.
  await getRootSql().unsafe(
    `CREATE DATABASE "${EPHEMERAL_DATABASE}" TEMPLATE "${TEMPLATE_DATABASE}" ` +
      `OWNER "${OWNER_ROLE}" STRATEGY FILE_COPY`
  );
  await getRootSql().unsafe(`ALTER ROLE "${OWNER_ROLE}" LOGIN`);
}

/** Strips the migration-time superuser bit — the owner is now exactly a plain non-superuser role that happens to own every table, the posture `FORCE` exists for. */
async function demoteOwnerRole(): Promise<void> {
  await getRootSql().unsafe(
    `ALTER ROLE "${OWNER_ROLE}" NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`
  );
}

/**
 * Gives migration 019's `awcms_app` a LOGIN + fixture password, exactly as
 * `sql/019_awcms_db_role_separation.sql`'s own header instructs a deployment to
 * (`ALTER ROLE awcms_app LOGIN PASSWORD '<secret>'`) — the migration ships it
 * NOLOGIN because a password is a secret and cannot be committed. No-op (and
 * `appRoleActivated` stays false) when the role does not exist.
 */
async function activateAppRole(): Promise<void> {
  if (!(await roleExists(APP_ROLE_NAME))) {
    appRoleActivated = false;
    return;
  }

  await getRootSql().unsafe(
    `ALTER ROLE "${APP_ROLE_NAME}" LOGIN PASSWORD '${APP_ROLE_PASSWORD}'`
  );
  appRoleActivated = true;
}

/** The same flip for migration 022's `awcms_worker`; see `getWorkerRoleSql()`. */
async function activateWorkerRole(): Promise<void> {
  if (!(await roleExists(WORKER_ROLE_NAME))) {
    workerRoleActivated = false;
    return;
  }

  await getRootSql().unsafe(
    `ALTER ROLE "${WORKER_ROLE_NAME}" LOGIN PASSWORD '${WORKER_ROLE_PASSWORD}'`
  );
  workerRoleActivated = true;
}

/**
 * Re-asserts the LOGIN grant on the two cluster-scoped runtime roles. They are
 * shared by every process on the cluster, and another process's teardown puts
 * them back to NOLOGIN, so a LONG-running consumer (the `bench:booking`
 * benchmark, minutes) that opens a NEW connection late can find them shut.
 * Idempotent and the same statement setup runs; a short test file never needs it.
 */
export async function reassertRuntimeRoleLogins(): Promise<void> {
  if (!integrationEnabled) {
    return;
  }

  await activateAppRole();
  await activateWorkerRole();
}

/**
 * `beforeAll` entry point for WORLD-1 files. Ref-counted + memoized: the first
 * caller provisions database + schema + `awcms_app`; later files reuse
 * it until the ref-count drops to zero. Does NOT touch `process.env`.
 */
export async function setupIntegrationDatabase(): Promise<void> {
  if (!integrationEnabled) {
    return;
  }

  refCount += 1;

  if (!setupPromise) {
    setupPromise = (async () => {
      await createEphemeralDatabase();
      await activateAppRole();
      await activateWorkerRole();
    })();
  }

  await setupPromise;
}

/**
 * `afterAll` entry point for WORLD-1 files. The last to release drops the
 * database. The template and the owner role stay for the next file.
 */
export async function teardownIntegrationDatabase(): Promise<void> {
  if (!integrationEnabled) {
    return;
  }

  refCount -= 1;

  if (refCount > 0) {
    return;
  }

  await adminSql?.close({ timeout: 1 });
  await ownerSql?.close({ timeout: 1 });
  await appRoleSql?.close({ timeout: 1 });
  await workerRoleSql?.close({ timeout: 1 });
  adminSql = undefined;
  ownerSql = undefined;
  appRoleSql = undefined;
  workerRoleSql = undefined;
  setupPromise = undefined;

  await dropEphemeralDatabase();
}

/**
 * Empties every runtime table in the EPHEMERAL database between tests,
 * preserving exactly the two things the MIGRATIONS own and no test may
 * recreate: `awcms_schema_migrations` (the runner's ledger — wiping it would
 * make the next migration run replay everything) and `awcms_permissions` (the
 * global ABAC seed catalog INSERTed by migrations — wiping it would silently
 * break every access check and turn real 200s into misleading 403s).
 * `awcms_email_worker_categories` (sql/410, ADR-0164) is preserved for the same
 * reason: it is migration-seeded data, and wiping it would make the worker
 * guard refuse every category, the hr notices included.
 * `awcms_workflow_resource_retention` (sql/756, ADR-0185) is preserved too: the
 * per-resource retention floors are migration-seeded, no application role can
 * write the table, and wiping it would silently turn every 120-month floor into
 * the 1,825-day default.
 *
 * ALSO resets the two pieces of PROCESS-GLOBAL in-memory state `withTenant`
 * consults on every call: the database circuit breaker and the work-class
 * gates. Both live in module memory, not Postgres, so emptying tables does not
 * touch them — and both are shared across every file in the one process
 * `bun test` uses. Without this reset, a PRIOR file that tripped the breaker (e.g.
 * `tenant-context-circuit-breaker.test.ts`, or any DB-gated test that saw real
 * failures) leaves it OPEN, and the first `withTenant` here returns `503
 * DATABASE_BUSY` before touching the database at all — turning a green suite
 * red for a reason unrelated to what it asserts. Same cross-file pollution the
 * project's own memory records from PR #157.
 */
export async function resetDatabase(): Promise<void> {
  resetDatabaseCircuitBreakerForTests();
  resetWorkClassGatesForTests();
  resetRateLimitForTests();

  await emptyRuntimeTables(getAdminSql());
}

/**
 * More table data than this (without TOAST and indexes) is emptied with
 * TRUNCATE: rewriting all tables is then cheaper than deleting row by row.
 */
const DELETE_LIMIT_BYTES = 8 * 1024 * 1024;

/** Two pages: a new GIN index, or a B-tree index with its first row. */
const NEW_INDEX_BYTES = 2 * 8192;

/**
 * Same end state as `TRUNCATE <all runtime tables> RESTART IDENTITY CASCADE`,
 * without its price. That statement gives every table, index and TOAST table
 * new storage, filled or not (about 2,500 files), and makes every connection
 * reload its catalog cache. Before every test, that was most of the suite's
 * time (Issue #2227). A test fills a few tables, so only those are emptied.
 * One thing is stricter: TRUNCATE leaves the column statistics of an earlier
 * test behind, and a bulk load that is planned with them can take ten times
 * as long.
 *
 * Suites rely on more than "no rows": without pages the heap order is the
 * insertion order again, and without statistics the planner treats the table
 * as a new one. VACUUM and the `pg_clear_*_stats` functions restore both. The
 * planner also reads the size of an index, which VACUUM never reduces, so an
 * index that has grown is rebuilt. If a snapshot that is still in use keeps
 * VACUUM from its work, TRUNCATE runs after all.
 */
async function emptyRuntimeTables(sql: Bun.SQL): Promise<void> {
  const tables = (await sql`
    SELECT oid::text AS oid, quote_ident(relname) AS name FROM pg_class
    WHERE relnamespace = 'public'::regnamespace
      AND relkind IN ('r', 'p')
      AND relname LIKE 'awcms\\_%'
      AND relname NOT IN ('awcms_schema_migrations', 'awcms_permissions',
                          'awcms_email_worker_categories',
                          'awcms_workflow_resource_retention')
  `) as { oid: string; name: string }[];

  if (tables.length === 0) {
    return;
  }

  const names = (list: readonly { name: string }[]) =>
    list.map((t) => t.name).join(", ");
  const oids = (list: readonly { oid: string }[]) =>
    `'{${list.map((t) => t.oid).join(",")}}'::oid[]`;
  const truncateAll = `TRUNCATE ${names(tables)} RESTART IDENTITY CASCADE`;

  const filled = await sql.begin(async (tx) => {
    // Like TRUNCATE, wait for a transaction that an earlier test left open.
    await tx.unsafe(`LOCK TABLE ${names(tables)} IN ACCESS EXCLUSIVE MODE`);
    const found = (await tx.unsafe(`
      SELECT oid::text AS oid, quote_ident(relname) AS name,
             pg_relation_size(oid)::float8 AS bytes
      FROM pg_class
      WHERE oid = ANY (${oids(tables)}) AND pg_relation_size(oid) > 0
    `)) as { oid: string; name: string; bytes: number }[];

    if (found.reduce((sum, t) => sum + t.bytes, 0) > DELETE_LIMIT_BYTES) {
      await tx.unsafe(truncateAll);
      return [];
    }

    if (found.length > 0) {
      // As with TRUNCATE: no DELETE triggers and no foreign key checks.
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx.unsafe(found.map((t) => `DELETE FROM ${t.name}`).join("; "));
    }
    await tx.unsafe(`
      SELECT setval(d.objid::regclass, s.seqstart, false)
      FROM pg_depend d JOIN pg_sequence s ON s.seqrelid = d.objid
      WHERE d.classid = 'pg_class'::regclass
        AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = ANY (${oids(tables)})
    `);
    return found;
  });

  if (filled.length > 0) {
    await sql.unsafe(`VACUUM (TRUNCATE) ${names(filled)}`);

    const grown = (await sql.unsafe(`
      SELECT indexrelid::regclass::text AS name FROM pg_index
      WHERE indrelid = ANY (${oids(filled)})
        AND pg_relation_size(indexrelid) > ${NEW_INDEX_BYTES}
    `)) as { name: string }[];

    if (grown.length > 0) {
      await sql.unsafe(grown.map((i) => `REINDEX INDEX ${i.name}`).join("; "));
    }
  }
  // Also of tables that were empty already: a test may have analyzed them.
  const tablesAndIndexes = `
    SELECT unnest(${oids(tables)})
    UNION ALL SELECT indexrelid FROM pg_index WHERE indrelid = ANY (${oids(tables)})`;
  await sql.unsafe(`
    SELECT pg_clear_relation_stats('public', relname) FROM pg_class
    WHERE reltuples >= 0 AND oid IN (${tablesAndIndexes});
    SELECT pg_clear_attribute_stats('public', relname, attname, stainherit)
    FROM pg_statistic
    JOIN pg_class ON pg_class.oid = starelid
    JOIN pg_attribute ON attrelid = starelid AND attnum = staattnum
    WHERE starelid IN (${tablesAndIndexes})
  `);
  const left = (await sql.unsafe(`
    SELECT count(*)::int AS tables FROM unnest(${oids(filled)}) AS oid
    WHERE pg_relation_size(oid) > 0
  `)) as { tables: number }[];

  if (left[0]!.tables > 0) {
    await sql.unsafe(truncateAll);
  }
}

// ===========================================================================
// WORLD 2 — the handler database (whatever getDatabaseClient() resolves to)
// ===========================================================================

let handlerDatabaseName: string | undefined;
let handlerDatabaseReady = false;

/**
 * The client the route handlers themselves use — `getDatabaseClient()`,
 * process-wide memoized and beyond this harness's control. In a full `bun test`
 * run it resolves to the migrated `DATABASE_URL` database. World-2 tests
 * (`module-tenant-lifecycle`) drive real handlers, which reach for this
 * internally, so their fixtures MUST target the same database — hence
 * `getHandlerAdminSql()`.
 */
export function getHandlerDatabaseClient(): Bun.SQL {
  return getDatabaseClient();
}

/**
 * `beforeAll` entry point for WORLD-2 files. Discovers which database
 * `getDatabaseClient()` (and `getSetupDatabaseClient()`, used by the setup
 * route) actually resolve to, and verifies it carries the migrated schema.
 * Returns `false` (with a warning) when the schema is absent — a clean skip,
 * never a hard failure, mirroring the `DATABASE_URL`-gating convention: this
 * lets a developer run the suite against a bare `postgres` database without a
 * red run.
 */
export async function ensureHandlerDatabaseReady(): Promise<boolean> {
  if (!integrationEnabled) {
    return false;
  }

  if (handlerDatabaseReady) {
    return true;
  }

  const client = getDatabaseClient();
  const rows = (await client`
    SELECT current_database() AS db,
           to_regclass('public.awcms_tenants') IS NOT NULL AS migrated
  `) as { db: string; migrated: boolean }[];

  handlerDatabaseName = rows[0]?.db;

  // The setup route uses a DIFFERENT client kind (`getSetupDatabaseClient`).
  // It must resolve to the SAME database, or a bootstrapped tenant would be
  // invisible to the handlers that then act on it. In this repo both fall back
  // to `DATABASE_URL`, so they agree — assert it rather than assume it.
  const setupRows = (await getSetupDatabaseClient()`
    SELECT current_database() AS db
  `) as { db: string }[];

  if (!rows[0]?.migrated || setupRows[0]?.db !== handlerDatabaseName) {
    console.warn(
      `[skip] the handler database (${handlerDatabaseName ?? "unknown"}) is not ` +
        `a migrated schema, or the app/setup clients disagree on which database ` +
        `they use (app=${handlerDatabaseName}, setup=${setupRows[0]?.db}). ` +
        `Run 'bun run db:migrate' against DATABASE_URL first. Skipping.`
    );
    return false;
  }

  handlerDatabaseReady = true;
  return true;
}

/**
 * SUPERUSER connection to the HANDLER database (the one `getDatabaseClient()`
 * uses), for seeding/reading/truncating the fixtures a route-handler test needs.
 * Built from the admin `DATABASE_URL` credentials repointed at the discovered
 * handler database, so it and the handlers act on the same rows even when
 * `getDatabaseClient()` itself is a non-superuser role that could not, say,
 * TRUNCATE. Requires `ensureHandlerDatabaseReady()` to have run.
 */
export function getHandlerAdminSql(): Bun.SQL {
  if (!handlerDatabaseName) {
    throw new Error(
      "getHandlerAdminSql() called before ensureHandlerDatabaseReady() resolved the handler database."
    );
  }

  if (!handlerAdminSql) {
    handlerAdminSql = new Bun.SQL(buildUrl(handlerDatabaseName), { max: 4 });
  }

  return handlerAdminSql;
}

/**
 * `afterAll` for WORLD-2 files: leaves the handler database as it found it
 * (empty of `awcms_*` runtime rows) and closes the admin pool. Other DB-gated
 * files share this database and run in their own sequential window, so a clean
 * table state on exit is the courteous default.
 */
export async function teardownHandlerDatabase(): Promise<void> {
  if (!integrationEnabled || !handlerDatabaseReady) {
    return;
  }

  await emptyRuntimeTables(getHandlerAdminSql());
  await handlerAdminSql?.close({ timeout: 1 });
  handlerAdminSql = undefined;
  handlerDatabaseReady = false;
  handlerDatabaseName = undefined;
}

/** `beforeEach` for WORLD-2 files — truncate the handler database + reset the process-global gates (see `resetDatabase`). */
export async function resetHandlerDatabase(): Promise<void> {
  resetDatabaseCircuitBreakerForTests();
  resetWorkClassGatesForTests();
  resetRateLimitForTests();

  await emptyRuntimeTables(getHandlerAdminSql());
}

// ===========================================================================
// Shared assertion + route-invocation helpers
// ===========================================================================

/**
 * Asserts a query is rejected by PostgreSQL (permission denied, RLS write
 * violation, FK violation, ...).
 *
 * Uses try/catch rather than `expect(promise).rejects.*`: per awcms-mini's own
 * hard-won note, `expect().rejects` against a `Bun.SQL` query promise HANGS the
 * process on this Bun version. Never rewrite these as `.rejects.toThrow()`.
 */
export async function assertRejected(
  promise: Promise<unknown>,
  what: string
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }

  throw new Error(`Expected PostgreSQL to reject ${what}, but it succeeded.`);
}

/**
 * {@link assertRejected} for a statement issued INSIDE a transaction
 * (Issue #1099). A rejected statement aborts the whole transaction, so a test
 * that catches the rejection and lets the callback return normally gets a
 * `COMMIT` on an aborted transaction: silently a `ROLLBACK` up to Bun 1.4.2,
 * `ERR_POSTGRES_COMMIT_ROLLED_BACK` from Bun 1.4.3. Running the statement in a
 * savepoint rolls only that statement back and leaves the transaction valid, so
 * the test behaves the same on both. Pass the statement as a function of the
 * savepoint handle: `assertRejectedInSavepoint(tx, (sp) => sp\`INSERT …\`, "…")`.
 */
export async function assertRejectedInSavepoint(
  tx: Bun.TransactionSQL,
  run: (sp: Bun.SQL) => Promise<unknown>,
  what: string
): Promise<Error> {
  return assertRejected(
    tx.savepoint((sp) => run(sp)),
    what
  );
}

// ---------------------------------------------------------------------------
// Cookie jar — only login/logout write cookies, but `resolveAuthInputs` reads
// them on every guarded route, so a jar must always be present.
// ---------------------------------------------------------------------------

export type CookieJar = {
  get(name: string): { value: string } | undefined;
  set(name: string, value: string, options?: unknown): void;
  delete(name: string, options?: unknown): void;
  has(name: string): boolean;
};

export function createCookieJar(): CookieJar {
  const store = new Map<string, string>();

  return {
    get: (name) =>
      store.has(name) ? { value: store.get(name) as string } : undefined,
    set: (name, value) => {
      store.set(name, value);
    },
    delete: (name) => {
      store.delete(name);
    },
    has: (name) => store.has(name)
  };
}

// ---------------------------------------------------------------------------
// Route invocation — a real Request + a minimal Astro context, calling the
// handler directly (no dev server, no build).
// ---------------------------------------------------------------------------

export type InvokeOptions = {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: unknown;
  params?: Record<string, string>;
  locals?: Record<string, unknown>;
  /** Astro's static route pattern (`context.routePattern`), for a route that reads it. */
  routePattern?: string;
  cookies?: CookieJar;
  /**
   * Public-form challenge (Issue #1353). By default `invoke` adds a SOLVED
   * challenge to the JSON body of a platform pre-session form when a challenge
   * provider is on and has a registered test solver, so a suite needs no per-route
   * edit. `false` opts out (to test the refusal); fields already in `body` are
   * never overwritten. A no-op when no provider is on (the default).
   */
  challenge?: false;
  /**
   * Opt out of a request hook by key (Issue #1469): `{ "my-hook": false }`.
   * Module hooks are registered on `ModuleDescriptor.harnessHooks`; `challenge`
   * above is the central hook's own opt-out.
   */
  hooks?: Record<string, false>;
};

export type InvokeResult<T = unknown> = {
  status: number;
  body: T;
  response: Response;
};

/**
 * The central request hook: a SOLVED public-form challenge for a platform
 * pre-session form (Issue #1353). Its opt-out is `challenge: false`. Module
 * hooks (`ModuleDescriptor.harnessHooks`, Issue #1469) run after it.
 */
const CHALLENGE_HOOK: RegisteredHarnessHook = {
  key: "challenge",
  paths: null,
  run: async (request) => {
    // The route-to-form map is what the owning modules DECLARED
    // (`publicFormChallengeForms`, Issue #1353), not a table in this file.
    const formName = resolvePublicFormForRoute(request.pathname);

    if (formName === undefined) {
      return null;
    }

    return solvePublicFormChallengeForTests(formName, request.tenantHeader);
  }
};

let moduleHooksPromise: Promise<RegisteredHarnessHook[]> | undefined;

/** The hooks modules declare, loaded once from their own `testing/` files. */
function loadModuleHooks(): Promise<RegisteredHarnessHook[]> {
  moduleHooksPromise ??= (async () => {
    const hooks: RegisteredHarnessHook[] = [];

    for (const module of listModules()) {
      for (const declared of module.harnessHooks ?? []) {
        const loaded = (await import(
          pathToFileURL(resolve(declared.file)).href
        )) as { harnessRequestHook?: ModuleHarnessRequestHook };

        if (typeof loaded.harnessRequestHook !== "function") {
          throw new Error(
            `${declared.file} must export harnessRequestHook (declared by ${module.key}.harnessHooks "${declared.key}").`
          );
        }

        hooks.push({
          key: declared.key,
          paths: declared.paths,
          run: loaded.harnessRequestHook
        });
      }
    }

    return hooks;
  })();

  return moduleHooksPromise;
}

async function withRequestHooks(
  options: InvokeOptions,
  method: string,
  path: string
): Promise<unknown> {
  const pathname = path.split("?")[0] ?? path;
  const tenantHeader =
    Object.entries(options.headers ?? {}).find(
      ([name]) => name.toLowerCase() === "x-awcms-tenant-id"
    )?.[1] ?? null;

  return applyRequestHooks(
    [CHALLENGE_HOOK, ...(await loadModuleHooks())],
    { method, pathname, tenantHeader },
    options.body,
    {
      ...options.hooks,
      ...(options.challenge === false ? { challenge: false } : {})
    }
  );
}

/**
 * Calls an Astro `APIRoute` with a synthetic context. Only the fields real
 * handlers destructure are provided (`request`, `url`, `params`, `locals`,
 * `cookies`, `clientAddress`); the single `as unknown as APIContext` cast is
 * centralized here so no test file needs it.
 */
export async function invoke<T = unknown>(
  handler: APIRoute,
  options: InvokeOptions = {}
): Promise<InvokeResult<T>> {
  const method = options.method ?? "GET";
  const path = options.path ?? "/";
  const url = new URL(`http://integration.test${path}`);
  const requestBody = await withRequestHooks(options, method, path);
  const hasBody = requestBody !== undefined && method !== "GET";

  const request = new Request(url.toString(), {
    method,
    headers: options.headers,
    body: hasBody ? JSON.stringify(requestBody) : undefined
  });

  const context = {
    request,
    url,
    params: options.params ?? {},
    locals: options.locals ?? {},
    routePattern: options.routePattern,
    cookies: options.cookies ?? createCookieJar(),
    clientAddress: "127.0.0.1"
  } as unknown as APIContext;

  // An anonymising erasure needs an enrolled holder on a fresh session
  // (Issue #1868): arrange it for suites that only USE the erasure; a suite
  // that tests the refusal sends `x-test-raw-session` and arranges its own.
  const headerEntries = Object.entries(options.headers ?? {});
  const rawSession = headerEntries.some(
    ([name]) => name.toLowerCase() === RAW_SESSION_HEADER
  );
  const bearer = headerEntries
    .find(([name]) => name.toLowerCase() === "authorization")?.[1]
    ?.replace(/^Bearer\s+/i, "");
  const priorMfa = process.env.AUTH_MFA_ENABLED;
  const prepared =
    !rawSession && bearer && isAnonymizeRequest(method, url.pathname);

  if (prepared) {
    await prepareErasureSession(bearer);
    process.env.AUTH_MFA_ENABLED = "true";
  }

  let response: Response;

  try {
    // As the middleware does for every request.
    response = await answerUnstorableText(() => handler(context));
  } finally {
    if (prepared) {
      if (priorMfa === undefined) delete process.env.AUTH_MFA_ENABLED;
      else process.env.AUTH_MFA_ENABLED = priorMfa;
    }
  }

  const text = await response.text();
  // A CSV answer (the lead export, Issue #1675) is handed back as its text;
  // everything else is parsed as before.
  const isCsv = (response.headers.get("content-type") ?? "").startsWith(
    "text/csv"
  );
  const body =
    text.length === 0
      ? (undefined as T)
      : isCsv
        ? (text as unknown as T)
        : (JSON.parse(text) as T);

  return { status: response.status, body, response };
}
