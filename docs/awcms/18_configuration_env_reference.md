🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](18_configuration_env_reference.id.md)

# Part 18 — Configuration and Environment Reference

> **Status (2026-07-14):** the `awcms` repo is only at the re-foundation stage
> (see [ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md)) —
> **no ERP module has been implemented yet**. This document is the
> **target standard/pattern** for foundation configuration (runtime, database,
> auth, sync, storage) that will apply once implementation starts — adapted
> from the [awcms-mini](https://github.com/ahliweb/awcms-mini) base which is
> already fully implemented, MINUS every env var specific to CMS features
> (blog/news portal, social publishing, public visitor analytics, news media
> R2) that is irrelevant to this repo's ERP scope. Env vars specific to ERP
> modules (finance, inventory, procurement, manufacturing, HR/payroll) and
> business integrations (payment gateway, marketplace, Coretax, logistics) DO
> NOT exist yet — they will be documented incrementally once those modules are
> actually built (see §ERP & business integrations — placeholder below), not
> written up front.

## Purpose

This document will complete the AWCMS foundation configuration reference: every
environment variable, optional feature flag, configuration precedence,
per-environment profiles, secret handling, and the offline/LAN-first deployment
topology that is the baseline of this ERP platform.

## Configuration principles

1. Every secret comes only from the **environment**, never from code/commits.
2. `.env` is ignored; `.env.example` holds placeholders only.
3. External providers (payment gateway, marketplace, tax/logistics, etc.) are
   **optional** behind a feature flag; off by default.
4. Core operations (e.g. transactions/bookkeeping) must not fail because a
   provider is off — graceful degradation (queue/pending), not hard failure.
5. Configuration is validated at boot; a missing required value stops the start
   with a clear message.
6. Soft delete is mandatory platform behaviour, not a feature flag;
   retention/purge is controlled by policy and workflow.
7. Runtime, build, and all tooling must be **Bun** (Bun-only); there is no
   `node` binary anywhere in the dev/build/deploy path.

## Runtime & tooling (Bun-only)

- **Runtime & package manager**: Bun (`packageManager: bun@x.y.z` pins the
  version). Every `package.json` script is invoked via `bun`/`bun run`; there is
  no `node`/`npm`/`npx`/`pnpm`/`yarn`.
- **Build/dev**: bins with a node shebang (astro/vite) are run with
  `bun --bun …` so they do not fall back to the `node` binary. Do not provide a
  `build:node` script variant.
- **Server**: native `Bun.serve`; if `@astrojs/node` (standalone) is used for
  SSR, the entry is run with `bun ./dist/standalone-entry.mjs` (the runtime is
  still Bun).
- **Database**: `Bun.sql` or `postgres` (postgres.js).
- **Deployment**: `deploy/systemd` `ExecStart` uses the `bun` path; the
  container image is based on `oven/bun` (not `node`). CI is Bun-only
  (setup-bun, `bun install --frozen-lockfile`, `bun test`,
  `bun --bun astro build`).
- **Allowed** (not a violation): importing `node:*` (Bun's built-in API) and
  `@types/*` in devDependencies — neither pulls in a Node.js runtime.

## Precedence

```mermaid
flowchart LR
  Def[Code default] --> Env[Environment variable] --> Set[awcms_tenant_settings - per tenant/entity] --> Eff[Effective configuration]
```

- Runtime/secrets (DB, auth, sync HMAC, provider key): from the
  **environment**.
- Tenant/entity preferences (locale, timezone, theme): from **`awcms_tenants`**;
  display feature flags: from **`awcms_tenant_settings`**. Managed through
  `GET/PATCH /api/v1/settings` and the `/admin/settings` screen (target plan).
- Soft delete/purge retention may become a tenant policy, but it must never
  disable audit, RLS, or the default `deleted_at IS NULL` filter.

## Environment variable reference

Legend: Required = needed to boot; Sensitive = must not leak into
logs/responses.

> **Status note**: the table below is the target standard for foundation
> configuration. `src/lib/config/registry.ts`, `scripts/validate-env.ts`, and
> `scripts/config-docs-check.ts` (structured config registry + three-way parity
> check between the registry/`.env.example`/this document) **have not been
> implemented** in this repo — they will be built following the same pattern as
> awcms-mini once foundation implementation starts.

### Application core

| Var                         | Required | Default                 | Sensitive | Purpose                                                                                                                                                                                                                                                                                                  |
| --------------------------- | -------- | ----------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                   | Yes      | `development`           | –         | development/test/production (`staging` REMOVED — ADR-0083)                                                                                                                                                                                                                                               |
| `APP_URL`                   | Yes      | `http://localhost:4321` | –         | Application base URL                                                                                                                                                                                                                                                                                     |
| `APP_PROCESS_COUNT`         | –        | `1`                     | –         | Application processes per container behind one port (ADR-0172, #1502). Positive decimal integer, at most the node's vCPU count; invalid values fail `config:validate` and the boot. Default 1 never loads the supervisor. Do not raise it until the ADR-0172 gates pass                                  |
| `APP_SHUTDOWN_TIMEOUT_MS`   | –        | `30000`                 | –         | Hard timeout of the drain on `SIGTERM` (ADR-0172, #1505), at any process count: stop accepting, finish in-flight, close the pools, else destroy connections and exit 1. Integer 1000 to 120000 ms; out-of-bounds fails `config:validate` and the boot. Set the orchestrator's stop grace period above it |
| `APP_HEADERS_TIMEOUT_MS`    | –        | `10000`                 | –         | Time to receive the request header, 1000 to 12000 ms. Bun closes an incomplete header at about 12 s whatever is set                                                                                                                                                                                      |
| `APP_REQUEST_TIMEOUT_MS`    | –        | `120000`                | –         | Time to receive the whole request (header and body), 45000 to 600000 ms. An open response, such as server-sent events, is not cut                                                                                                                                                                        |
| `APP_KEEP_ALIVE_TIMEOUT_MS` | –        | `5000`                  | –         | How long an idle keep-alive connection is kept (about 1 s more in practice), 1000 to 600000 ms. Behind a reverse proxy, set it above the proxy's idle upstream timeout                                                                                                                                   |
| `LOG_LEVEL`                 | –        | `info`                  | –         | `debug`/`info`/`warning`/`error`; `warn` is accepted as an alias for `warning` and logs a one-time notice (finding D3 — it used to validate, match no level, and silently fall back to `info`)                                                                                                           |
| `AUDIT_LOG_RETENTION_DAYS`  | –        | `730`                   | –         | Retention of `awcms_audit_events` (days), used by the audit log purge job                                                                                                                                                                                                                                |
| `FORM_DRAFT_RETENTION_DAYS` | –        | `30`                    | –         | Retention of `expired`/`abandoned` form drafts (days)                                                                                                                                                                                                                                                    |

The default timezone/locale per tenant/entity is planned to come from data
(`awcms_tenants`/`awcms_tenant_settings`), not env vars — following the
awcms-mini pattern that deprecated `APP_TIMEZONE`/`APP_DEFAULT_LOCALE` as env
vars because their effective value always comes from the DB per tenant.

### Database & pool

| Var                                     | Required                 | Default                           | Sensitive    | Purpose                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------------ | --------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                          | Yes                      | –                                 | Yes          | Runtime PostgreSQL connection; point it at the `awcms_app` role (see §Database role model)                                                                                                                                                                                                                                                                               |
| `AWCMS_APP_DB_PASSWORD`                 | –                        | –                                 | Yes          | Password of the `awcms_app` role used by the container init script; must match the password in `DATABASE_URL`                                                                                                                                                                                                                                                            |
| `DATABASE_POOL_MAX`                     | –                        | `20`                              | –            | Max pool connections (kind `app`; also the default for `worker`/`setup` unless overridden)                                                                                                                                                                                                                                                                               |
| `DATABASE_POOL_MAX_WORKER`              | –                        | falls back to `DATABASE_POOL_MAX` | –            | Override for max pool connections of kind `worker`                                                                                                                                                                                                                                                                                                                       |
| `DATABASE_POOL_MAX_SETUP`               | –                        | falls back to `DATABASE_POOL_MAX` | –            | Override for max pool connections of kind `setup`                                                                                                                                                                                                                                                                                                                        |
| `DATABASE_STATEMENT_TIMEOUT_MS`         | –                        | `15000`                           | –            | Statement timeout                                                                                                                                                                                                                                                                                                                                                        |
| `DATABASE_PGBOUNCER`                    | –                        | `false`                           | –            | PgBouncer mode (transaction) for the web role; workers then need a direct `WORKER_DATABASE_URL` (`runJob` and `config:validate` fail otherwise)                                                                                                                                                                                                                          |
| `WORKER_DATABASE_URL`                   | –                        | falls back to `DATABASE_URL`      | Yes          | Separate connection + pool for background jobs/cron; must be a DIRECT PostgreSQL URL, never PgBouncer. Opt-in to the `awcms_worker` role (sql/022) — see §Database role model. Needed for `email:dispatch`, `whatsapp:dispatch` and `whatsapp:media:fetch` to open a tenant channel credential when the web login is `awcms_app` (`sql/1340`)                            |
| `APP_DIRECT_DATABASE_URL`               | –                        | –                                 | Yes          | DIRECT (never PgBouncer) `awcms_app` PostgreSQL URL for the three app-role scheduled jobs (`hr-commission:intents:post`, `omnichannel-inbox:sla`, `channel-accounts:oauth-state:sweep`). Required when `DATABASE_PGBOUNCER=true` (they and `config:validate` fail otherwise); ignored otherwise. Job-scoped credential, never logged (Issue #2102)                       |
| `SETUP_DATABASE_URL`                    | –                        | falls back to `DATABASE_URL`      | Yes          | Separate connection + pool for `POST /api/v1/setup/initialize`. Opt-in to the `awcms_setup` role (sql/022)                                                                                                                                                                                                                                                               |
| `SECURITY_READINESS_PROBE_DATABASE_URL` | –                        | unset                             | Yes (secret) | Privileged login used by `security:readiness` for its rolled-back behavioural probes only, in the same database as `DATABASE_URL`. Set for that command only, never for the application or a job                                                                                                                                                                         |
| `SETUP_BOOTSTRAP_TOKEN`                 | First setup (production) | –                                 | Yes          | The operator's token for the first setup, at least 32 characters (`openssl rand -hex 32`). With `APP_ENV=production` setup is refused when it is unset or too short, or when the request header `X-Setup-Bootstrap-Token` does not match. Elsewhere it is checked only when set. Not needed once setup has run; `config:validate` warns when it is missing in production |

#### Database role model

What **actually exists** in this repo (Issue #141, #160, #163) is **four**
roles: the migration owner, `awcms_app`, and — opt-in —
`awcms_worker`/`awcms_setup`.

1. **Migration owner** (superuser/owner) — used by `bun run db:migrate` only.
   The only role that can `ALTER`/`DROP`/`CREATE`/`GRANT`. The runner reads the
   **same** env var (`DATABASE_URL`), so run migrations with that var overridden
   to the owner's connection string, not `awcms_app`.
2. **`awcms_app`** ("web runtime", `DATABASE_URL`) — serves every HTTP request
   and every background job. Created by
   `sql/019_awcms_db_role_separation.sql`: not a superuser, not BYPASSRLS, not
   a table owner, DML only (no DDL). That is where RLS finally becomes a real
   security boundary: `FORCE ROW LEVEL SECURITY` (migration 017) closes the
   table-owner bypass, but SUPERUSER/BYPASSRLS walks past RLS regardless of
   FORCE — so both halves must be present, and before 019 that was **not** the
   case.
   It is created NOLOGIN without a password; a deployment activates it once with
   `ALTER ROLE awcms_app LOGIN PASSWORD '<secret>';` (the password never enters
   a migration).
   The fail-closed default GUC `app.current_tenant_id =
'00000000-0000-0000-0000-000000000000'` is set on this role as well:
   a query touching an RLS table outside `withTenant()` gets **zero rows**, not
   an `unrecognized configuration parameter` error and not another tenant's
   data.

Narrowing of global table grants (Issue #160,
`sql/021_awcms_db_role_grants_narrow.sql`): on **global tables without RLS**,
`awcms_app` **no longer** holds the excess DML that was residual #159 — it is
now **read-only** on `awcms_permissions` (the permission catalogue, seeded only
by migrations) and `awcms_schema_migrations` (the migration ledger, written only
by `db:migrate` as owner), and it **cannot `DELETE`** from `awcms_tenants` or
`awcms_setup_state`. What is **deliberately kept** because the `awcms_app` code
path genuinely uses it: `INSERT`/`SELECT` on `awcms_tenants` (INSERT through
the setup wizard that falls back to the `awcms_app` connection), `UPDATE` on
`awcms_tenants` at **column level only** (see below), and `awcms_setup_state`
(`INSERT`/`UPDATE`/`SELECT`, singleton lock via the setup path), plus full DML
on the module-registry tables (`awcms_modules` + its descendants) written at
request time by module-management. Regressions (a
new global table swept up in blanket DML from default privileges, or a new
tenant-scoped table that is RLS-forced but **ungranted** → `permission denied`)
are caught by the `security:readiness` check "Runtime role table grants match
least-privilege matrix".

Column-level `UPDATE` on `awcms_tenants` (Issue #1996,
`sql/1001_awcms_tenants_app_column_update.sql`): the tenant root has no RLS
(ADR-0003), so `sql/021` leaving table-wide `UPDATE` meant a flaw on any
`awcms_app` path could rewrite another tenant's `tenant_code`, `status` or name
with only the `WHERE` clause in code as a fence. `awcms_app` now holds `UPDATE`
on exactly nine columns, the union of what the two real writers assign: the
tenant-settings screen (`tenant_name`, `legal_name`, `default_locale`,
`default_theme`, `updated_at`, `updated_by`) and the suspend/restore endpoints
(`status`, `suspended_at`, `suspension_reason`, `updated_at`). Any other
column (`id`, `tenant_code`, `created_at`, `created_by`, and every column a later
migration adds) is refused with `permission denied` (SQLSTATE `42501`) until a
reviewed migration grants it, together with
`GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS` in `scripts/security-readiness.ts`.
**Breaking for custom code:** a deployment that updates another column of
`awcms_tenants` as `awcms_app` must move that write into a migration (as the
owner) or extend the grant. The `security:readiness` check "Runtime role table
grants match least-privilege matrix" compares the updatable column set with that
list exactly and reports a re-grant of table-wide `UPDATE`.

3. **`awcms_worker`** ("background worker", `WORKER_DATABASE_URL`) and
4. **`awcms_setup`** ("bootstrap/setup", `SETUP_DATABASE_URL`) — created by
   `sql/022_awcms_db_worker_setup_roles.sql` (Issue #163, the second half of the
   mini-045 role split; the first half = narrowing `awcms_app` in sql/021).
   `awcms_worker` serves seven cron workers (audit purge, object/email/
   domain-event/workflow/reporting dispatch), `awcms_setup` serves the
   `POST /api/v1/setup/initialize` bootstrap. Each holds only the
   per-write-path GRANTs its code actually uses (traced per script in THIS
   repo, not copied from mini — mini's visitor-analytics/blog/form-drafts
   worker set does not exist here), with **zero** access to the global
   catalogues it does not touch (`awcms_permissions`,
   `awcms_schema_migrations`, `awcms_setup_state`, the module registry).
   Neither is superuser/BYPASSRLS/owner, both carry the same fail-closed default
   GUC as `awcms_app`, and both are NOLOGIN without a password until a
   deployment activates them.

**OPT-IN, not breaking.** `getWorkerDatabaseClient`/`getSetupDatabaseClient`
(`src/lib/database/client.ts`) still fall back to `DATABASE_URL` (the
`awcms_app` connection) when `WORKER_DATABASE_URL`/`SETUP_DATABASE_URL` are
empty — a deployment that manages a single connection string keeps working
unchanged, and the roles simply sit there unused until a URL is pointed at them.
The benefit of opting in: **pool isolation** (a slow job does not exhaust the
connections serving HTTP,
`DATABASE_POOL_MAX_WORKER`/`DATABASE_POOL_MAX_SETUP`) **plus real
least-privilege role isolation**. The honest consequence of this optional
design: isolating `awcms_app` from `awcms_tenants`/`awcms_setup_state` is only
**complete** once `SETUP_DATABASE_URL` points at `awcms_setup` — until then the
setup wizard still runs its INSERT/UPDATE as `awcms_app` through the fallback
path (exactly why sql/021 kept `awcms_app`'s INSERT/UPDATE on both of those
tables).

Grant regressions for BOTH role layers are caught by the `security:readiness`
check: a new global table swept into blanket DML or a new tenant-scoped table
ungranted on `awcms_app` by "Runtime role table grants match least-privilege
matrix"; and `awcms_worker`/`awcms_setup` that — when provisioned — are
under/over-granted relative to their matrix by "Worker/setup least-privilege
role grants match matrix" (non-blocking when the role is not yet provisioned:
the default fallback). Compared with the state before 019 (everything through a
superuser), this is a firm layered improvement.

Grant reads use the `pg_*` catalogs, so run `security:readiness` with the application's `DATABASE_URL` (`awcms_app`); see [`production-readiness.md`](production-readiness.md) §Database login.

#### Deployment-aware capacity (target)

The plan is the same cross-instance connection capacity model as awcms-mini —
per-process pool/work-class versus the PostgreSQL/PgBouncer capacity approved
for the whole fleet of instances, validated through the
`database:capacity:check` command before go-live.

| Var                                             | Required | Default        | Sensitive | Purpose                                                                                                                                                                                                       |
| ----------------------------------------------- | -------- | -------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_WORK_CLASS_QUEUE_MULTIPLIER`          | –        | `4`            | –         | FIFO queue depth per work class = max concurrency x this number; when full -> immediate reject (503 + `Retry-After`)                                                                                          |
| `DATABASE_CAPACITY_APP_INSTANCES_MIN`           | –        | `1`            | –         | Minimum `app` (web/SSR) instances expected to run concurrently                                                                                                                                                |
| `DATABASE_CAPACITY_APP_INSTANCES_EXPECTED`      | –        | `1`            | –         | Expected steady-state `app` instances                                                                                                                                                                         |
| `DATABASE_CAPACITY_APP_INSTANCES_MAX`           | –        | `1`            | –         | Horizontal upper bound of `app` instances                                                                                                                                                                     |
| `DATABASE_CAPACITY_WORKER_INSTANCES_MIN`        | –        | `0`            | –         | Minimum `worker` instances (periodic scripts, not always-on daemons)                                                                                                                                          |
| `DATABASE_CAPACITY_WORKER_INSTANCES_EXPECTED`   | –        | `1`            | –         | Expected steady-state `worker` instances                                                                                                                                                                      |
| `DATABASE_CAPACITY_WORKER_INSTANCES_MAX`        | –        | `1`            | –         | Horizontal upper bound of `worker` instances                                                                                                                                                                  |
| `DATABASE_CAPACITY_SETUP_INSTANCES_MIN`         | –        | `0`            | –         | Minimum `setup` instances                                                                                                                                                                                     |
| `DATABASE_CAPACITY_SETUP_INSTANCES_EXPECTED`    | –        | `0`            | –         | Expected steady-state `setup` instances                                                                                                                                                                       |
| `DATABASE_CAPACITY_SETUP_INSTANCES_MAX`         | –        | `1`            | –         | Horizontal upper bound of `setup` instances                                                                                                                                                                   |
| `DATABASE_CAPACITY_PGBOUNCER_MAX_CLIENT_CONN`   | –        | `200`          | –         | Expected `max_client_conn` from `pgbouncer.ini` (when `DATABASE_PGBOUNCER=true`)                                                                                                                              |
| `DATABASE_CAPACITY_PGBOUNCER_DEFAULT_POOL_SIZE` | –        | `20`           | –         | Expected `default_pool_size` from `pgbouncer.ini` (when `DATABASE_PGBOUNCER=true`)                                                                                                                            |
| `DATABASE_CAPACITY_PGBOUNCER_POOL_COUNT`        | –        | derived        | –         | Number of distinct (database, user) pools PgBouncer keeps; `default_pool_size` applies per pool. Derived from the role/database pairs in `DATABASE_URL`/`WORKER_DATABASE_URL`/`SETUP_DATABASE_URL` when unset |
| `DATABASE_CAPACITY_LIVE_URL`                    | –        | `DATABASE_URL` | Yes       | URL straight to PostgreSQL for `database:capacity:check --live` (defaults to `DATABASE_URL`)                                                                                                                  |
| `DATABASE_PGBOUNCER_VERIFY_ADMIN_URL`           | –        | –              | Yes       | Privileged direct URL used only by `database:pgbouncer:verify` for one scratch table                                                                                                                          |
| `DATABASE_CAPACITY_APPROVED_CONNECTIONS`        | –        | `100`          | –         | PostgreSQL/PgBouncer connection budget approved for this deployment                                                                                                                                           |
| `DATABASE_CAPACITY_RESERVED_ADMIN_CONNECTIONS`  | –        | `5`            | –         | Connections reserved for admin/migration/backup-restore — never used by app/worker/setup runtime sizing                                                                                                       |

The defaults above are meant to be safe for a single-instance LAN-first
topology without PgBouncer. Raise the instance MAX vars only when you genuinely
scale out horizontally.

### Auth & security

| Var                                         | Required         | Default                                  | Sensitive | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ---------------- | ---------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SESSION_TTL_MIN`                      | –                | `120`                                    | –         | Session lifetime (opaque token, stored as `token_hash` — not a JWT). Allowed range 1–10080 (7 days, #1837): `config:validate` refuses a larger value and the runtime falls back to `120` with a warning. The ceiling keeps the 30-day retention of an ended session (counted from `expires_at`, #1833) bounded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN`        | –                | `60`                                     | –         | Inactivity timeout for `aal2` sessions, in minutes (#1642). Allowed range 5–60 (the ceiling is the NIST SP 800-63B-4 AAL2 figure); a value outside it fails `config:validate` and falls back to the default at runtime. Enforced from the database on every request; the activity stamp (`awcms_sessions.last_seen_at`, sql/484) is rewritten at most once per minute.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN`        | –                | `720`                                    | –         | Inactivity timeout for `aal1` sessions, in minutes (#1642). Allowed range 5–1440; same validation and enforcement as the `aal2` value. Only bites when `AUTH_SESSION_TTL_MIN` is longer than it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `IDENTITY_ACCESS_GRANTER_BOUND_MODE`        | –                | `report`                                 | –         | ADR-0191 steps 3a/3b: bound on a role grant (every section 1 path, role restore, and business-scope assignment or its revocation). `off` skips; `report` (default; also unset/empty) audits `grant_bound_would_refuse` without refusing; `enforce` refuses with 409 `ROLE_NOT_WITHIN_HOLDINGS`, or `SCOPE_NOT_WITHIN_HOLDINGS` for a scope a confined granter does not hold. Other values fail `config:validate` and fail closed to `enforce` at runtime. Before `enforce`, run `bun run identity-access:granter-bounds:report -- --tenant <uuid> [--days 30] [--max 200]` (step 4, read-only, per tenant; `--max`, 1 to 5000, caps the pending artifacts examined per kind, unexpired first): it lists the assigners whose recent grants would be refused and the pending invitations and unredeemed delegated grants that exceed their creator's holdings (not re-checked at redemption), and ends with a VERDICT line. Resolve what it lists (widen the assigner's holdings, or revoke and reissue the artifact), rerun until the verdict is safe, then set `enforce`, and keep this switch one extra release. |
| `AUTH_COOKIE_SECURE`                        | Yes (production) | –                                        | –         | The runtime sets the session cookie's `Secure` attribute **only** when the value is exactly `"true"` — a variable that is **not set means a cookie WITHOUT `Secure`**, which is why the rule is inverted: in production `config:validate` rejects any value other than `"true"`, including the unset state (fail-closed, `scripts/validate-env.ts`; the absent state is gated by `tests/validate-env.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AUTH_LOGIN_MAX_ATTEMPTS`                   | –                | `5`                                      | –         | Login lockout — **per principal**, one counter per human across every tenant (ADR-0086)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AUTH_REAUTH_MAX_FAILURES_PER_SESSION`      | –                | `3`                                      | –         | Wrong current passwords one SESSION may present to the re-authentication check (password change, MFA enrolment) before that session is revoked and the person's credential epoch advanced (#1641). Allowed 1–10; outside the range fails `config:validate` and falls back to the default at runtime. Independent of the login lockout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_LOGIN_RATE_LIMIT_MAX`                 | –                | `20`                                     | –         | Login rate limit per source+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `AUTH_LOGIN_RATE_LIMIT_WINDOW_SEC`          | –                | `60`                                     | –         | Login rate limit time window (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TRUSTED_PROXY_ENABLED`                     | Yes (production) | `false`                                  | –         | Must be explicit in production. `true` when behind a trusted proxy (the nginx profile); `false` when directly exposed. Choosing wrong breaks the login rate limit in both directions — see the note below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `TRUSTED_PROXY_HOP_COUNT`                   | –                | `1`                                      | –         | Number of trusted hops in front of this process. The client entry is counted from the RIGHT by this number; entries to its left can be written by an attacker and are never read (#438). Rejected by `config:validate` when `TRUSTED_PROXY_ENABLED` is not `true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AUTH_IP_HASH_SECRET`                       | –                | –                                        | secret    | HMAC key for the login audit `ipHash`; empty → a random per-process key (hashes are not comparable across restarts); REQUIRED (`config:validate` fails closed) when `APP_INSTANCE_COUNT` x `APP_PROCESS_COUNT` > 1, #1577                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `IDEMPOTENCY_HMAC_SECRET`                   | Yes (production) | –                                        | secret    | HMAC-SHA-256 key of the idempotency request hash (ADR-0145). At least 32 characters, not a placeholder. Production refuses to boot and `config:validate` fails without it; elsewhere empty gives a per-process random key (a replay after a restart or on another instance answers 409). Rotating it makes retries of earlier requests answer 409 (safe, never a double run).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_PASSWORD_RESET_TOKEN_TTL_MIN`         | –                | `30`                                     | –         | Password reset token lifetime                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_PASSWORD_RESET_RATE_LIMIT_MAX`        | –                | `5`                                      | –         | Forgot/reset rate limit per source+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC` | –                | `900`                                    | –         | Password reset rate limit time window (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_INVITATION_TOKEN_TTL_HOURS`           | –                | `168`                                    | –         | Invitation link lifetime, in HOURS (ADR-0082). Resend rotates the token so the TTL is recomputed from the resend; the database limits resends to 5 per row                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AUTH_INVITATION_RATE_LIMIT_MAX`            | –                | `5`                                      | –         | Invitation preview/accept rate limit per source+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_INVITATION_RATE_LIMIT_WINDOW_SEC`     | –                | `900`                                    | –         | Invitation rate limit time window (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `AUTH_ONLINE_SECURITY_ENABLED`              | –                | `false`                                  | –         | Gate for full-online-only auth hardening — see §Full-online auth security hardening below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AUTH_ONLINE_SECURITY_PROFILE`              | –                | `disabled`                               | –         | `disabled` (default) or `full_online`; must be `full_online` when `AUTH_ONLINE_SECURITY_ENABLED=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `TURNSTILE_ENABLED`                         | –                | `false`                                  | –         | Cloudflare Turnstile bot protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TURNSTILE_SITE_KEY`                        | if Turnstile     | –                                        | –         | Public site key (not a secret) — rendered in the `/login` widget                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TURNSTILE_SECRET_KEY`                      | if Turnstile     | –                                        | Yes       | Secret key — server-side verification only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `TURNSTILE_VERIFY_TIMEOUT_MS`               | –                | `5000`                                   | –         | Timeout for the Cloudflare siteverify call (ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BLOG_VIDEO_EMBED_ENABLED`                  | –                | `false`                                  | –         | ADR-0110 — adds the one `youtube-nocookie.com` origin to the CSP `frame-src` so a `video_news` block's embed can load. Unset, the embed renders and the browser blocks it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AUTH_PASSKEY_ENABLED`                      | –                | `false`                                  | –         | Passkey (WebAuthn) ceremonies, ADR-0168; ships off. The RP ID is always the exact `APP_URL` host (Q2, no override). When `true`, `config:validate` checks the extra origins against it and the verifier probe is warmed at start-up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTH_PASSKEY_EXTRA_ORIGINS`                | –                | –                                        | –         | Comma-separated extra allowed origins, each exactly `https://host[:port]`; each host must equal the `APP_URL` host or be a dot-boundary subdomain of it. The `APP_URL` origin is always allowed. The public-suffix test is a short built-in list, not the full Public Suffix List; the exact-host RP ID is the real defence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `AUTH_MFA_ENABLED`                          | –                | `false`                                  | –         | MFA/TOTP login challenge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `AUTH_MFA_SECRET_ENCRYPTION_KEY`            | if MFA           | –                                        | Yes       | AES-256-GCM key (base64, 32 bytes) for encryption-at-rest of the TOTP secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AUTH_MFA_RECOVERY_PEPPER_KEYS`             | if MFA           | –                                        | Yes       | Pepper key ring (`keyId:base64,…`, first writes, all verify, 32 bytes each) for the keyed hash of MFA recovery codes; must not share a key with `AUTH_MFA_SECRET_ENCRYPTION_KEY`; see `mfa-totp-step-up.md` §2a                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_MFA_TOTP_ISSUER`                      | –                | `AWCMS`                                  | –         | Issuer name shown in the authenticator app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AUTH_MFA_TOTP_PERIOD_SEC`                  | –                | `30`                                     | –         | TOTP time-step length (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_MFA_TOTP_DIGITS`                      | –                | `6`                                      | –         | Number of TOTP code digits (`6` or `8`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AUTH_MFA_CHALLENGE_TTL_SEC`                | –                | `300`                                    | –         | MFA login challenge lifetime (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_MFA_RATE_LIMIT_MAX`                   | –                | `5`                                      | –         | MFA verification rate limit per source+tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_MFA_RATE_LIMIT_WINDOW_SEC`            | –                | `300`                                    | –         | MFA verification rate limit time window (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AUTH_GOOGLE_LOGIN_ENABLED`                 | –                | `false`                                  | –         | Google OIDC login                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AUTH_GOOGLE_CLIENT_ID`                     | if Google        | –                                        | –         | OAuth client ID from the Google Cloud Console                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_GOOGLE_CLIENT_SECRET`                 | if Google        | –                                        | Yes       | OAuth client secret — server-side token exchange only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `AUTH_GOOGLE_ALLOWED_DOMAINS`               | –                | –                                        | –         | Comma-separated list of email domains allowed to auto-link; empty = auto-link is always refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_GOOGLE_REDIRECT_PATH`                 | –                | `/api/v1/auth/providers/google/callback` | –         | OAuth callback path under `APP_URL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTH_SSO_ENABLED`                          | –                | `false`                                  | –         | Generic tenant OIDC SSO                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY`        | if SSO           | –                                        | Yes       | AES-256-GCM key (base64, 32 bytes) for encryption-at-rest of a provider's client secret — different from the MFA key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_SSO_CLIENT_SECRET_<SUFFIX>`           | –                | –                                        | Yes       | The ONLY variable names a tenant SSO provider may name in `clientSecretEnvVar` (`^AUTH_SSO_CLIENT_SECRET_[A-Z0-9_]{1,48}$`). None exists by default; create one per provider. Any other name is refused at write time AND re-refused when the secret is read, so a row written before the rule cannot keep working                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `AUTH_SSO_DISCOVERY_TIMEOUT_MS`             | –                | `5000`                                   | –         | Timeout for tenant OIDC provider discovery/JWKS/token-exchange (ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTH_SSO_MAX_PROVIDERS_PER_TENANT`         | –                | `20`                                     | –         | Limit on the number of active provider rows per tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

**Upgrading with `IDENTITY_ACCESS_GRANTER_BOUND_MODE=enforce`.** Since ADR-0191
amendment 4 the switch also covers business-scope assignment, so a deployment
already on `enforce` refuses there from the first start of the new version. To
see the effect first, set `report` for the upgrade, read the impact report after
a period of normal use, then return to `enforce`. The cost: there is one switch
for all paths, so while it is `report` the bound refuses nothing on the other
nine paths either. Since amendment 5 it covers the revocation of an assignment
too: `enforce` answers 409 `LAST_SCOPE_ASSIGNMENT` when somebody who is confined
ends a person's last confinement, the one that ends last. The impact report prints how many people could
still end one (`canEndLast`); make sure it is not 0 before `enforce`.

### Full-online auth security hardening (optional, target)

A shared gate for online-only features: Cloudflare Turnstile, MFA/TOTP, Google
OIDC login, generic tenant OIDC SSO, and the admin policy UI. It is **not** a
replacement for the `APP_ENV=production` deployment model — an offline/LAN
deployment is planned to be operationally production-grade without ever needing
these online-only features.

- `AUTH_ONLINE_SECURITY_ENABLED` unset (or not `"true"`) → every online-only
  hardening feature is considered off; no provider credential of any kind is
  required. This is the default for every offline/LAN deployment.
- `AUTH_ONLINE_SECURITY_ENABLED=true` requires
  `AUTH_ONLINE_SECURITY_PROFILE=full_online` — any other value (including an
  explicitly contradictory `"disabled"`) is planned to fail `config:validate`.
- The plan is one centralised helper (the `isFullOnlineSecurityActive(env)`
  pattern) that every online/provider-related feature must call before doing
  anything online/provider-related — do not re-derive the "both must agree"
  rule anywhere else.
- **Cloudflare Turnstile** — planned to be validated independently of the gate
  above, but runtime activation requires BOTH (gate ∧ `TURNSTILE_ENABLED=true`).
  It applies to `POST /auth/login`, `/auth/password/forgot`,
  `/auth/password/reset`, `/setup/initialize` — the token is verified
  server-side against Cloudflare siteverify BEFORE the expensive password/DB
  work. Verification is fail-closed by design; only a genuine transport failure
  to Cloudflare opens its circuit breaker — a normal `success:false` response
  (the client token really is wrong) does not trip the breaker.
- **MFA/TOTP** — `AUTH_MFA_ENABLED` is planned to be validated independently of
  the gate above, but runtime activation requires BOTH. MFA is **opt-in per
  identity**, not mandatory tenant-wide. The TOTP secret is encrypted at rest
  (AES-256-GCM, `AUTH_MFA_SECRET_ENCRYPTION_KEY`) — the only application secret
  that is reversibly encrypted rather than hashed, because it must be
  recomputable to verify a code. Recovery codes are 80-bit and stored as an
  HMAC under a server-side pepper ring (`AUTH_MFA_RECOVERY_PEPPER_KEYS`). A
  password reset does NOT disable MFA.
- **Google OIDC login** — the provider account is linked via `sub` (the OIDC
  subject), NEVER via email — auto-link by email only happens when
  `email_verified` is true AND its domain is in `AUTH_GOOGLE_ALLOWED_DOMAINS`
  (empty = auto-link is always refused, fail-closed). The ID token is fully
  cryptographically verified (signature, issuer, audience, expiry, nonce).
- **Generic tenant OIDC SSO** — a PARALLEL path for tenant-configured providers
  (Okta, Azure AD, Keycloak, etc.), separate from Google OIDC login. The
  provider's client secret is either AES-256-GCM encrypted OR an env-var
  reference — exactly one, never both, and never plaintext in any API response.
  **Break-glass enforcement**: `sso_required=true` or
  `password_login_enabled=false` cannot be saved unless at least one break-glass
  identity is currently active — re-checked from the DB at SAVE time and at
  readiness/go-live time.
- **Admin policy UI** — shows a status summary of every feature above; in every
  offline/LAN/local deployment (the default) the page only shows read-only
  information, without any form or table.

### Request body size limits (target)

Planned as code constants (not env vars) — deliberately not made configurable
so that no deployment can silently loosen the hard ceiling without a code
review. Every `/api/*` handler that accepts a body reads through the
`readJsonBody`/`readTextBody`/`readFormBody` helpers (replacing direct
`request.json()`/`.text()`/`.formData()`) — enforcing the declared
`Content-Length` BEFORE any byte is read, plus streaming byte counting for
chunked bodies/bodies without a `Content-Length`. The planned tiers:
`default` (128 KiB, the majority of CRUD/settings/auth endpoints),
`large` (5 MiB, content-heavy/batch endpoints — e.g. finance/inventory data
import, `sync/push`/`sync/objects` batches). The hard ceiling is 10 MiB — no
tier may exceed it. An oversized body is always `413 PAYLOAD_TOO_LARGE`.

One route reads its body in two stages (`openStagedBody`, Issue #2323): the
Meta webhook `POST /api/v1/whatsapp/webhooks/meta/{token}` takes 128 KiB from
any caller and up to 3 MiB once the callback token is good, and gives the whole
body 30 seconds to arrive. A reverse proxy in front must let 3 MB through on
that path.

### Sync & node

| Var                               | Required  | Default | Sensitive | Purpose                                                                                                                                                                                          |
| --------------------------------- | --------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AWCMS_SYNC_ENABLED`              | –         | `false` | –         | Enable hybrid sync (offline-first outbox)                                                                                                                                                        |
| `AWCMS_SYNC_HMAC_SECRET`          | if sync   | –       | Yes       | HMAC signature; optional when `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` is set                                                                                                                           |
| `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` | node keys | –       | Yes       | Key ring for the per-node sync keys (ADR-0200): `keyId:base64`, 32 random bytes each, used nowhere else. Without it no key is issued or accepted and a newly registered node cannot be activated |
| `AWCMS_SYNC_MAX_SKEW_SEC`         | –         | `300`   | –         | Anti-replay tolerance in seconds, 1 to 600. The runtime caps a larger value at 600 and reads a non-number as 300                                                                                 |
| `SYNC_HMAC_ALLOW_LEGACY`          | –         | `false` | –         | Accept v1 signatures, which are not bound to a tenant or node. Refused by default; `true` only while older nodes move to v2. `security:readiness` fails in production while it is on             |

Node identity is planned to come from the `awcms_sync_nodes` table (DB),
registered automatically through the header/HMAC on the first sync request —
not a separate env var (following the awcms-mini finding that deprecated
`AWCMS_MINI_NODE_ID` because no code ever read it).

### Storage

| Var                             | Required | Default             | Sensitive | Purpose                                                                                                                                 |
| ------------------------------- | -------- | ------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `R2_ENABLED`                    | –        | `false`             | –         | Enable R2 object storage (e.g. finance document attachments, inventory item photos)                                                     |
| `R2_ACCOUNT_ID`                 | if R2    | –                   | –         | R2 account (an identifier, not a credential)                                                                                            |
| `R2_ACCESS_KEY_ID`              | if R2    | –                   | Yes       | R2 credential                                                                                                                           |
| `R2_SECRET_ACCESS_KEY`          | if R2    | –                   | Yes       | R2 credential                                                                                                                           |
| `R2_BUCKET`                     | if R2    | –                   | –         | Bucket                                                                                                                                  |
| `OBJECT_SYNC_UPLOAD_TIMEOUT_MS` | –        | `10000`             | –         | Dispatcher upload timeout                                                                                                               |
| `OBJECT_SYNC_LOCAL_ROOT_PATH`   | –        | `./var/object-sync` | –         | The only directory the object-sync dispatcher may read a queued object from; a node's `localPath` is relative to it and cannot leave it |

Local filesystem storage (`STORAGE_DRIVER`/`LOCAL_STORAGE_PATH`) is
deliberately not made a separate env var — following the awcms-mini finding
that the local/R2 switch really only needs one flag (`R2_ENABLED`).

**Media library per-image cap (`NEWS_MEDIA_R2_MAX_UPLOAD_BYTES`).** The
`media_library` upload flow (`NEWS_MEDIA_R2_*`, separate from the `R2_*` block
above) accepts at most **2 MiB (`2097152` bytes) per image by default** (it was
10 MiB; Issue #1221). Set the variable to a positive integer number of bytes to
change it, for example `10485760` to keep the old limit. The admin media screen
compresses an oversize JPEG/PNG/WebP in the browser to fit and refuses a GIF over
the cap; the server enforces the cap at upload-session creation and again at
finalize regardless. Details:
[`src/modules/media-library/README.md`](../../src/modules/media-library/README.md)
§Upload size cap.

**Private media objects (ADR-0186, Issue #1745).** An optional second R2 block,
OFF unless all three values are set. A private object has no public URL and is
served only through `POST /api/v1/media/objects/{id}/download-url`, a bearer link
that lives 300 s by default and never more than 900 s. It needs its OWN bucket
(no public domain, no r2.dev address, no cache rule) and its OWN key pair scoped to
that bucket; the bucket must differ from `NEWS_MEDIA_R2_BUCKET` and from
`sync-storage`'s `R2_BUCKET`, and the pair from both of those pairs. Without them
the endpoint answers 503 `MEDIA_PRIVATE_UNAVAILABLE` for every id (it never falls
back to the public bucket). `bun run security:readiness` reports a half-configured
or non-separate block as critical; Cloudflare's token scope and the bucket's lack
of a public domain are operator steps it cannot see. The key pair is held by the
web process and by one job only, `news-media:reconcile` (ADR-0186 slice S3: it lists
and deletes in that bucket); no other job container receives it.

| Var                                                | Required | Default | Sensitive | Purpose                                                                                                                                                 |
| -------------------------------------------------- | -------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEWS_MEDIA_R2_PRIVATE_BUCKET`                     | if used  | –       | –         | Name of the private bucket (a name, not a credential)                                                                                                   |
| `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID`              | if used  | –       | Yes       | Access key of a token scoped to the private bucket only                                                                                                 |
| `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY`          | if used  | –       | Yes       | Its secret                                                                                                                                              |
| `NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS`     | –        | `300`   | –         | Default lifetime of a minted link; held under the ceiling                                                                                               |
| `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` | –        | `900`   | –         | Ceiling, absolute at 900 in code (the variable can only lower it): a request above it is lowered to it, never refused (a leaked link cannot be revoked) |

### Edge cache / Varnish (ADR-0042)

An OPTIONAL cache tier in front of the application
(`src/lib/edge-cache/config.ts`,
[`edge-cache-architecture.md`](edge-cache-architecture.md)). None of these
variables is set by default, and not being set means the subsystem is
**genuinely inert** — no surrogate header, no invalidation, no behavioural
change. Turning it on is a two-sided change: the application is configured here
AND a Varnish container is put in front
(`infra/varnish/docker-compose.varnish.yml`).

| Var                                         | Required    | Default           | Sensitive | Purpose                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ----------- | ----------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EDGE_CACHE_MODE`                           | –           | `off`             | –         | `off` (inert) \| `auto` (TTL ramps up only when the origin is under pressure — recommended) \| `on` (always advertise the declared TTL). The mode NEVER changes WHAT may be cached — that is a fail-closed allow-list                                                                                                                                      |
| `EDGE_CACHE_PURGE_ENDPOINT`                 | if enabled  | –                 | –         | The Varnish listener that receives `BAN` (invalidation) requests, e.g. `http://varnish:80`. Without it, edited content keeps being served until the TTL expires. Note: purge reaches **Varnish only** — see §Purge reach limits in `edge-cache-architecture.md`                                                                                            |
| `EDGE_CACHE_PURGE_TOKEN`                    | if endpoint | –                 | Yes       | At least 32 random characters, checked by `config:validate`. Shared secret for the `X-Edge-Purge-Token` header, must match the Varnish container's. An endpoint WITHOUT a token = a CRITICAL `security:readiness` finding: the VCL rejects unauthenticated BANs, every invalidation fails with 403 and the site serves stale content while looking healthy |
| `VARNISH_PUBLISH_ADDRESS`                   | –           | `127.0.0.1`       | –         | Read by the Varnish compose overlay only: the address its port 8080 is published on. Keep it private                                                                                                                                                                                                                                                       |
| `EDGE_CACHE_MAX_TTL_SECONDS`                | –           | `300`             | –         | Hard ceiling on the advertised edge TTL; it clamps any surface declaring something longer. A value of `0` while the cache is active = nothing is ever cached (reported by the validator)                                                                                                                                                                   |
| `EDGE_CACHE_STALE_WHILE_REVALIDATE_SECONDS` | –           | `600`             | –         | How long the edge may serve a stale copy while revalidating in the background — the main thundering-herd protection for the database                                                                                                                                                                                                                       |
| `EDGE_CACHE_AUTO_REQUEST_RATE_THRESHOLD`    | –           | `5`               | –         | The sustained requests/second threshold that starts the `auto` mode TTL ramp (full TTL is reached at 2× the threshold)                                                                                                                                                                                                                                     |
| `EDGE_CACHE_AUTO_LATENCY_THRESHOLD_MS`      | –           | `250`             | –         | The rolling-average origin latency threshold (ms) that starts the `auto` mode TTL ramp                                                                                                                                                                                                                                                                     |
| `EDGE_CACHE_AUTO_WINDOW_SECONDS`            | –           | `60`              | –         | The measurement window for the `auto` mode thresholds (seconds)                                                                                                                                                                                                                                                                                            |
| `EDGE_CACHE_PUBLIC_SURFACES`                | –           | `pressure`        | –         | `pressure` (mode decides the TTL) \| `always` (declared public surfaces advertise their TTL and a CDN `s-maxage` regardless of load; keep `EDGE_CACHE_MAX_TTL_SECONDS` ≤ 300). Never widens WHAT is cacheable                                                                                                                                              |
| `EDGE_CACHE_PURGE_BATCH_SIZE`               | –           | `200`             | –         | Purge queue rows drained per tenant per `bun run edge-cache:purge` pass                                                                                                                                                                                                                                                                                    |
| `EDGE_CACHE_CDN_PURGE`                      | –           | `off`             | –         | `on` enables the CDN purge-by-tag after the Varnish BAN and the `Cache-Tag` header (Issue #1282); anything else is off. Flag on with missing settings below = the purge worker refuses to run                                                                                                                                                              |
| `EDGE_CACHE_CDN_ZONE_ID`                    | –           | –                 | –         | CDN zone identifier for purge (environment only; never committed)                                                                                                                                                                                                                                                                                          |
| `EDGE_CACHE_CDN_API_TOKEN`                  | –           | –                 | secret    | CDN API token limited to cache purge on one zone; job-scoped to `edge-cache:purge`                                                                                                                                                                                                                                                                         |
| `EDGE_CACHE_CDN_API_BASE`                   | –           | Cloudflare v4 API | –         | Optional API base override; `https://`, or `http://` on loopback only                                                                                                                                                                                                                                                                                      |

The most expensive misconfiguration is not the one that turns boot red: an
endpoint without a token (every invalidation fails with 403, stale content forever)
and a `MAX_TTL` raised without noticing (one careless declaration pins stale
content at the edge) — both are checked by
`config:validate`/`security:readiness`, not guessed at.

### Email (notifications — target)

Planned as a reusable base module for password reset, system announcements, and
workflow notifications (e.g. finance/procurement approvals needing multi-level
sign-off) — provider-neutral.

| Var                                      | Required   | Default       | Sensitive | Purpose                                                                                                                                                               |
| ---------------------------------------- | ---------- | ------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_ENABLED`                          | –          | `false`       | –         | Enable the email module                                                                                                                                               |
| `EMAIL_PROVIDER`                         | if enabled | –             | –         | Email provider adapter (`log` for dev without credentials)                                                                                                            |
| `EMAIL_FROM_ADDRESS`                     | if enabled | –             | –         | Default sender address                                                                                                                                                |
| `EMAIL_FROM_NAME`                        | –          | `AWCMS`       | –         | Default sender name                                                                                                                                                   |
| `EMAIL_SEND_TIMEOUT_MS`                  | –          | `10000`       | –         | Timeout for a single send attempt (dispatcher)                                                                                                                        |
| `EMAIL_SEND_MAX_RETRIES`                 | –          | `5`           | –         | Retry attempt limit before a final `failed`                                                                                                                           |
| `EMAIL_MAILKETING_API_VERSION`           | –          | `v1`          | –         | Mailketing API version: `v1` (default) or `v2` (opt-in, fixed host, header-only token; Issue #1159)                                                                   |
| `EMAIL_MAILKETING_V2_AUTH_SCHEME`        | –          | `x-api-token` | –         | Header carrying the Mailketing v2 token: `x-api-token` (default; live-corroborated) or `bearer`; any other value is a configuration error (Issue #1159, ADR-0151 Q12) |
| `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE` | –          | unset         | –         | Opt-in: warn that Mailketing v1 is deprecated while v1 is in use; changes no behaviour                                                                                |
| `EMAIL_MAILKETING_V2_VERIFIED`           | –          | unset         | –         | Stage-2 acknowledgement for Mailketing v2; production v2 is NOT approved until the live check is done (silences the UNVERIFIED warning only)                          |

Tenant-owned Mailketing accounts and verified senders (Issue #1160, ADR-0151
section 2). Accounts, tokens and sender identities are `channel_accounts`
records (`CHANNEL_ACCOUNTS_ENABLED`, `CHANNEL_SECRETS_ENCRYPTION_KEYS`), never
environment variables; tenant senders always use Mailketing v2.

| Variable                              | Default | Purpose                                                                                                                                          |
| ------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EMAIL_SENDER_ROUTING_ENABLED`        | unset   | Exactly `true` switches tenant senders on. Off: a named sender is refused, the policy is unused, tenant-sender rows are never claimed            |
| `EMAIL_SENDER_HEALTH_MAX_AGE_MINUTES` | `360`   | A sender's verification or its account's credit older than this is stale and HOLDS the mail; run `email:senders:verify` more often than this     |
| `EMAIL_MAILKETING_CREDIT_FLOOR`       | `100`   | Below this reported balance every sender of the account is held (`0` holds only on an unknown balance)                                           |
| `EMAIL_SENDER_RATE_PER_HOUR`          | `300`   | Local cap per tenant sender per trailing hour (ADR-0151 M9)                                                                                      |
| `EMAIL_SENDERS_VERIFY_DATABASE_URL`   | unset   | SECRET login of `email:senders:verify` as role `awcms_email_senders_verify` (`sql/460`); NO fallback to `DATABASE_URL`; job-scoped (Issue #1479) |
| `EMAIL_SENDER_DNS_EVIDENCE_ENABLED`   | `true`  | Advisory SPF/DKIM/DMARC lookups from the jobs container; `false` switches them off. Never changes a sender status (Issue #1479)                  |
| `EMAIL_SENDER_DKIM_SELECTORS`         | empty   | Comma list (max 5) of DKIM selectors to look up; empty means DKIM is `not_checked`                                                               |

Mailketing delivery callbacks (Issue #1161, ADR-0151 section 5, `strict` mode).
Mailketing documents no way to authenticate a callback, so every event is
quarantined as unauthenticated and changes no state until an operator confirms
it.

| Variable                               | Default  | Purpose                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_WEBHOOK_ENABLED`                | unset    | Exactly `true` opens `POST /api/v1/email/webhooks/mailketing/{token}`; otherwise it answers `404`                                                                                                                                                                                                                                                   |
| `EMAIL_WEBHOOK_RATE_PER_MINUTE`        | `120`    | Accepted requests per minute per callback URL, after proof (10..6000)                                                                                                                                                                                                                                                                               |
| `EMAIL_WEBHOOK_SOFT_BOUNCE_THRESHOLD`  | `3`      | Soft/unclassified bounces of one recipient on DISTINCT messages in 30 days before an operator may confirm one (2..20)                                                                                                                                                                                                                               |
| `EMAIL_WEBHOOK_MAX_PENDING`            | `5000`   | Pending (unreviewed) provider events per tenant (100..100000); past it, further bounces and unsubscribes are not recorded until operators review the queue                                                                                                                                                                                          |
| `EMAIL_WEBHOOK_MODE`                   | `strict` | Exactly `restrictive-only` lets a bounce bound to a provider message id add an audited, reversible suppression by itself (ADR-0151 K19.3); anything else, including `authenticated`, is `strict`                                                                                                                                                    |
| `EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR` | `200`    | `restrictive-only` only: automatic suppressions per tenant per trailing hour (1..10000); past it the event stays pending for an operator                                                                                                                                                                                                            |
| `EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE`       | unset    | `restrictive-only` only; exactly `true` also lets an unsubscribe suppress by itself (otherwise it stays pending). RISK: it binds by recipient (no message id), so the holder of the callback URL can suppress any recipient this account mailed in 30 days (security mail still passes); redact `/api/v1/email/webhooks/mailketing/*` in proxy logs |

Concrete email provider credentials (e.g. `EMAIL_<PROVIDER>_API_TOKEN`) are
added once that provider adapter is actually implemented — they are not
registered up front.

### Data lifecycle (target)

Planned as a System Foundation module for a cross-module registry of
high-volume tables and a lifecycle engine (retention/partitioning/archive/legal
hold/safe purge) — relevant for high-volume ERP finance/transaction data with
long-term retention/audit obligations.

| Var                                | Required | Default                        | Sensitive    | Purpose                                                                                                                                                                                                                                         |
| ---------------------------------- | -------- | ------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` | –        | `./var/data-lifecycle-archive` | –            | Filesystem root where the local/offline archive adapter writes its artifacts. Must be set (persistent, backed up), and the root must hold a `.awcms-archive-store` file, for the append-only histories to be archived and deleted (Issue #1397) |
| `WORKFLOW_PURGE_DATABASE_URL`      | –        | unset                          | Yes (secret) | Login of `workflow:purge` as role `awcms_workflow_purge` (`sql/792`, `sql/947`); NO fallback and no shared login next to it; job-scoped (Issue #1818, ADR-0185)                                                                                 |
| `WORKFLOW_PURGE_ENABLED`           | –        | `false`                        | –            | The second key of the workflow purge: the job deletes only with `--commit` AND this exactly `true`; `--commit` without it is refused (Issue #1818)                                                                                              |

### crm_leads contact points (ADR-0153, Issues #1166, #1683)

| Var                            | Required | Default | Sensitive    | Purpose                                                                                                                                                                                                                                                                        |
| ------------------------------ | -------- | ------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CRM_LEADS_ENCRYPTION_KEYS`    | –        | unset   | Yes (secret) | `keyId:base64` ring that encrypts every lead contact point (AES-256-GCM); first key writes, all read; shares no key with the hash ring; job-scoped to `crm-leads:contacts:rekey` and the web; a product may add its one erasure-notice job (#2378), which needs this ring only |
| `CRM_LEADS_HASH_KEYS`          | –        | unset   | Yes (secret) | `keyId:base64` ring that keys the per-tenant contact-point hash; same rules; job-scoped to `crm-leads:contacts:rekey` and the web                                                                                                                                              |
| `CRM_LEADS_REKEY_DATABASE_URL` | –        | unset   | Yes (secret) | Login of `crm-leads:contacts:rekey` as role `awcms_crm_lead_rekey` (`sql/954`, ships `NOLOGIN`); NO fallback and no shared login next to it; job-scoped (Issue #1683)                                                                                                          |

Rotation of the channel key ring (Issue #2352, ADR-0148 section 5):

| Var                                  | Required | Default | Sensitive    | Purpose                                                                                                                                                                                                             |
| ------------------------------------ | -------- | ------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHANNEL_SECRETS_REKEY_DATABASE_URL` | –        | unset   | Yes (secret) | Login of `channel-accounts:secrets:rekey` as role `awcms_channel_secret_rekey` (`sql/1086`, ships `NOLOGIN`); NO fallback and no shared login next to it; from the job's own secret file, never the web environment |

### WhatsApp: optional switches (ADR-0133, Issues #2347, #2359)

The other `WHATSAPP_*` variables are in `.env.example` and the module README.

| Var                                   | Required | Default | Sensitive | Purpose                                                                                                                                                                                                                   |
| ------------------------------------- | -------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WHATSAPP_USER_ID_RECIPIENTS_ENABLED` | –        | `false` | –         | Exactly `true` lets a module send to somebody Meta names only by a business-scoped user id. Read when a message is queued. Switch it on after `sql/1065` has run and the web app AND the jobs run a version that knows it |
| `WHATSAPP_MEDIA_FETCH_ENABLED`        | –        | `false` | –         | Exactly `true` lets a module ask for a file somebody sent. Read by the web process and the jobs. Switch it on after `whatsapp:media:fetch` is scheduled and `lookaside.fbsbx.com` can be reached                          |

### ERP & business integrations — placeholder

There are no env vars specific to ERP modules (finance/accounting, inventory/
warehouse, procurement, manufacturing, HR/payroll) or to external business
integrations (payment gateway, marketplace, tax/Coretax, logistics provider) in
this repo — **no module has been implemented yet** (see the status above).

As those modules start being built, their env vars will be documented here
following the same pattern as every other section above: an `*_ENABLED` flag
defaulting to `false`, credentials only from the environment/a secret manager
(never a tenant-controlled DB column unless there is an explicitly documented
accepted risk), a circuit breaker + timeout per provider, graceful degradation
when a provider is off (the transaction is still recorded, synchronisation to
the provider is deferred — not a total failure), and cross-field validation
through `config:validate`/`security:readiness`. See
[`templates/module-proposal-template.md`](templates/module-proposal-template.md)
and
[`templates/module-admission-decision-checklist.md`](templates/module-admission-decision-checklist.md)
for the admission process for a new module, including the checklist specific to
external providers.

## Feature flag

```mermaid
flowchart LR
  Boot[Boot] --> Val[Env validation]
  Val --> Flags{Feature flags}
  Flags -->|R2 off| L[Local storage]
  Flags -->|EMAIL_ENABLED off| Q0[Email module - outbox waits, dispatcher does not run]
  Flags -->|Sync off| LanOnly[LAN-only]
  Flags -->|External ERP provider off| Q1[Transaction still recorded - synchronisation to the provider deferred]
```

Rule: a feature being off does not stop core operations (recording
transactions); messages/objects/documents still enter the queue and wait for
the feature to be enabled.

## Complete `.env.example` (recommended, target)

```env
# Core
APP_ENV=development
APP_URL=http://localhost:4321
LOG_LEVEL=info
AUDIT_LOG_RETENTION_DAYS=730
FORM_DRAFT_RETENTION_DAYS=30

# Database
DATABASE_URL=postgres://awcms:awcms_password@localhost:5432/awcms
DATABASE_POOL_MAX=20
DATABASE_STATEMENT_TIMEOUT_MS=15000
DATABASE_PGBOUNCER=false

# Auth
AUTH_SESSION_TTL_MIN=120
AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN=60
AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN=720
AUTH_COOKIE_SECURE=true
AUTH_LOGIN_MAX_ATTEMPTS=5
AUTH_REAUTH_MAX_FAILURES_PER_SESSION=3
AUTH_LOGIN_RATE_LIMIT_MAX=20
AUTH_LOGIN_RATE_LIMIT_WINDOW_SEC=60
AUTH_PASSWORD_RESET_TOKEN_TTL_MIN=30
AUTH_PASSWORD_RESET_RATE_LIMIT_MAX=5
AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC=900
AUTH_ONLINE_SECURITY_ENABLED=false
AUTH_ONLINE_SECURITY_PROFILE=disabled
TURNSTILE_ENABLED=false
TURNSTILE_VERIFY_TIMEOUT_MS=5000
AUTH_PASSKEY_ENABLED=false
AUTH_MFA_ENABLED=false
AUTH_MFA_TOTP_ISSUER=AWCMS
AUTH_MFA_TOTP_PERIOD_SEC=30
AUTH_MFA_TOTP_DIGITS=6
AUTH_MFA_CHALLENGE_TTL_SEC=300
AUTH_MFA_RATE_LIMIT_MAX=5
AUTH_MFA_RATE_LIMIT_WINDOW_SEC=300
AUTH_GOOGLE_LOGIN_ENABLED=false
AUTH_GOOGLE_REDIRECT_PATH=/api/v1/auth/providers/google/callback
AUTH_SSO_ENABLED=false
AUTH_SSO_DISCOVERY_TIMEOUT_MS=5000
AUTH_SSO_MAX_PROVIDERS_PER_TENANT=20

# Sync
AWCMS_SYNC_ENABLED=false
AWCMS_SYNC_HMAC_SECRET=change-me
AWCMS_SYNC_MAX_SKEW_SEC=300
SYNC_HMAC_ALLOW_LEGACY=false

# Storage
OBJECT_SYNC_UPLOAD_TIMEOUT_MS=10000
OBJECT_SYNC_LOCAL_ROOT_PATH=./var/object-sync
R2_ENABLED=false

# Email (notifications)
EMAIL_ENABLED=false
EMAIL_FROM_NAME=AWCMS
EMAIL_SEND_TIMEOUT_MS=10000
EMAIL_SEND_MAX_RETRIES=5

# ERP & business integrations (not present yet — see §ERP & business integrations above)
```

## Per-environment profiles

| Environment         | Characteristics                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| development         | All providers off, local DB, cookie not secure                                                             |
| production (online) | HTTPS, secret manager, tested backup+restore, sync optional                                                |
| **offline/LAN**     | No internet; sync/R2/external providers off or deferred; core operations still fully running; local backup |

Three, not four: `staging` was removed from the deployment profile vocabulary
([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)
as amended). Its isolation contract did not disappear with it — it applies to
any second environment someone stands up, and is written down in
[`environments.md`](environments.md) §Second-environment isolation contract.
`test` is still an accepted `APP_ENV` value for automated test execution; that
is not a deployment profile.

## LAN-first deployment topology

```mermaid
flowchart TB
  subgraph LAN["Office / Warehouse / LAN"]
    P1[Operational Application 1]
    P2[Operational Application 2]
    A1[Admin]
    Srv[AWCMS - Bun/Astro]
    DB[(PostgreSQL)]
    Bak[Local backup]
    Srv --- DB
    Srv --- Bak
    P1 --- Srv
    P2 --- Srv
    A1 --- Srv
  end
  Srv -. when online .-> Cloud[(Central server / R2 / external ERP provider)]
```

- One LAN server runs the application + PostgreSQL; clients connect over the
  local network.
- External providers & sync only when online; core operations do not depend on
  them.
- Deployment: `deploy/systemd`, `deploy/nginx`, `deploy/pgbouncer`,
  `deploy/backup` (planned, following the awcms-mini pattern).

## Configuration validation at boot

- A missing required var → fail to start with a clear message (without leaking
  the value).
- A flag enabled without credentials (e.g. `R2_ENABLED=true` without a key) →
  fail to start.
- Secrets never enter logs (redaction).

## Acceptance criteria (target)

- Boot validates the env; a missing required var stops the start with a safe message.
- A provider being off does not stop core operations; messages/objects/documents enter the queue.
- Secrets come only from the env; none in code/commits/logs/responses.
- Tenant preferences (locale/theme) come from `awcms_tenants`, not hardcoded.
- The offline/LAN profile runs fully without internet.
