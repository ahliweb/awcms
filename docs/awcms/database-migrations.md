🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](database-migrations.id.md)

# Database Migration Runner

> **Document status (AWCMS).** This migration runner mechanism is inherited
> directly from the `awcms-mini` technical base (Issue 0.2 in the origin repo) and
> has not been re-adapted/re-verified in the AWCMS repo — no ERP domain
> migration has been written yet. The conventions below are the standard that applies
> the moment the first ERP module migration is added.

This document records the AWCMS PostgreSQL migration runner.

## Step 0 — take AND verify a backup

Applies to every shared environment — production, and any second
environment someone stands up beside it. This is not
advice, it is the first step: migrations in this repo are **forward-only**
(there is no `down`), so the only real rollback path is a
restore. A backup that has never been restore-tested is not a rollback path —
it is just a file.

```bash
# 1. take the backup (custom format + sha256 sidecar, verified right there and then)
DATABASE_URL=<owner/privileged url> \
BACKUP_DIR=/var/backups/awcms \
./deploy/backup/backup-postgres.sh

# 2. prove the dump can genuinely be restored — a verify-only drill:
#    restore into a single-use database, inspect it, then DROP it.
#    Without --target this script NEVER touches the live database.
DATABASE_URL=<owner/privileged url> \
./deploy/backup/restore-postgres.sh /var/backups/awcms/awcms_<db>_<timestamp>.dump
```

Step 2 is not optional. `backup-postgres.sh` only proves the file is
readable; `restore-postgres.sh` is what proves its contents become a
database again — including that tables with `FORCE ROW LEVEL SECURITY` survive
the round-trip. Tenant isolation lost during a restore is a
silent failure: everything looks healthy, and not a single tenant is
separated.

The PostgreSQL database here is a Coolify-managed container with no
published port, so both scripts are run as one-shot containers
sharing the DB container's network namespace — exactly the same pattern
as running the migrations themselves (see
[`environments.md`](environments.md) §Running migrations, and the
comment header in each script for the full `docker run` command).

Record the dump filename, its `sha256`, and the time of the drill in the deploy notes —
that is the evidence
[`production-preflight-runbook.md`](production-preflight-runbook.md)
Stage 2 asks for before `--backup-verified` may be used.

> The at-rest encryption and the HMAC-signed manifest the runbook mentions
> do **not exist yet**; both scripts refuse to run (rather than silently
> ignoring it) when the key variable is set, so nobody assumes a
> plain dump is encrypted.

## Command

```bash
DATABASE_URL=postgres://awcms:awcms_password@localhost:5432/awcms bun run db:migrate
```

`DATABASE_URL` must come from the environment. Do not commit `.env`, database dumps, or production credentials.

## Runner contract

- The runtime is Bun, via `bun scripts/db-migrate.ts`.
- The driver is `Bun.SQL`, not `pg` or a Node.js adapter.
- Migration files are read from `sql/` and ordered by the numeric value of their prefix, with full file name as tie-break (see ADR-0130, Issue #911).
- File names must follow `NNN_awcms_<area>_<description>.sql` or `NNNN_awcms_<area>_<description>.sql`. A new file takes a number above the highest one in `sql/`; no band is reserved, and the area in the name says who owns the file (ADR-0130, amended 2026-12-27). Exactly three or four digits; five-digit and two-digit prefixes are rejected, and so is one number written at two widths (`0100_` next to `100_`).
- The runner ensures the `awcms_schema_migrations` table exists.
- Migrations already recorded are skipped.
- A SHA-256 checksum is stored for every applied migration.
- If an already-applied migration changes, the runner stops and demands a new migration.
- Every new migration runs inside the runner's transaction; an outer `BEGIN; ... COMMIT;` wrapper may exist in older files and is stripped before execution.
- The runner sets `lock_timeout = 5s` and `statement_timeout = 15min` on its own session, right after the advisory lock is taken — this is not the operator's responsibility on the command line. `lock_timeout` prevents a single DDL statement waiting on `ACCESS EXCLUSIVE` from queueing every request behind it (the most common way a "quick" `ALTER TABLE` takes the site down); `statement_timeout` puts an upper bound on a backfill that overruns. A migration that genuinely needs longer states so itself with `SET LOCAL statement_timeout` inside its own file, so the intent is readable where the reviewer looks.
- Errors stop the process with a non-zero exit code.
- Error messages never print the `DATABASE_URL` value.

## Flow

```mermaid
flowchart TD
  A[Read sql/*.sql] --> B[Validate file names]
  B --> C[Compute checksum]
  C --> D[Take advisory lock]
  D --> E{Already recorded?}
  E -- Yes --> F{Checksum matches?}
  F -- Yes --> G[Skip]
  F -- No --> H[Stop non-zero]
  E -- No --> I[Run inside a transaction]
  I --> J[Record name + checksum]
  J --> K[Continue]
  G --> K
```

## Rules for writing a new migration

1. Add a new file in `sql/` with the next number.
2. Do not edit a migration that has ever been applied in a shared environment or production.
3. Do not put secrets, customer/financial/payroll data dumps, or real environment values in SQL.
4. Tenant-scoped schema (including ERP entities: ledger, inventory, procurement, manufacturing, HR/payroll) must follow the PostgreSQL + RLS standard in the relevant governance/ADR documents (see ADR-0001 and the other foundation ADRs still to come for RLS/RBAC-ABAC).
5. Deletable resources must use soft delete columns per the soft-delete/immutability ADR standard inherited from the base.
</content>
6. Every trigger function (`RETURNS trigger`) and every `SECURITY DEFINER` function must end with `SET search_path = pg_catalog, public, pg_temp` (Issue #1046). `awcms_app` and `awcms_worker` hold `TEMP`, and PostgreSQL searches the temp schema _before_ `public` for unqualified relation names, so a role can `CREATE TEMP TABLE` a same-named shadow and feed a guard fake rows. `pg_temp` must be named, and last: `SET search_path = public` alone does not help. Put the clause on the `CREATE`, and repeat it on every `CREATE OR REPLACE` (which replaces the whole definition, `SET` included); or add `ALTER FUNCTION … SET search_path = …` in a later migration. `bun run db:function-search-path:check` folds `sql/` in order, judges each function's FINAL definition, and is part of `bun run check`; `tests/integration/function-search-path.integration.test.ts` checks `pg_proc.proconfig` on a migrated database.
7. A new foreign key between two tenant-scoped tables (both carry `tenant_id`; the parent is not `awcms_tenants`) must be composite, `FOREIGN KEY (tenant_id, <col>) REFERENCES <parent> (tenant_id, id)` (the parent needs a `UNIQUE (tenant_id, id)`), or be paired with a same-tenant trigger (precedent: `sql/327`). A bare `<col> REFERENCES <parent> (id)` proves the parent exists but not that it belongs to the same tenant. `tests/integration/tenant-scoped-foreign-keys.integration.test.ts` reads `pg_constraint` on a migrated database and fails for any single-column key of that shape that is not in `scripts/lib/tenant-scoped-fk-ledger.ts`. The ledger lists the keys that exist today (each written only after the application resolved the parent inside the caller's tenant; `tests/integration/cross-tenant-parent-reference.integration.test.ts` pins the priority paths) and only shrinks: delete an entry in the same change that migrates its key, because a stale entry fails too. A deliberate cross-tenant reference needs a ledger entry classified `cross-tenant-by-design` with a written reason. Issue #1747 widens the catalogue: `tests/integration/tenant-fk-catalogue.integration.test.ts` (logic in `scripts/lib/tenant-fk-catalogue.ts`) also fails on a table with no owner in `scripts/lib/table-ownership-registry.ts`, on a foreign key whose owner pair (child module to parent module, parent not `awcms_tenants`) is not in `CROSS_OWNER_FK_PAIRS`, and on an `ON DELETE CASCADE` across owners without a reasoned entry in `CASCADE_EXCEPTIONS`; a new table therefore needs its registry entry in the same change as its migration.
8. Migrating an existing single-column key to a composite one (Issue #1640) is three migrations, because the runner holds a file's locks to its end and so cannot do `CREATE INDEX CONCURRENTLY`: (1) the parent gets `UNIQUE (tenant_id, id)` via `CREATE UNIQUE INDEX` (SHARE lock: reads continue, writes to that parent wait) then `ADD CONSTRAINT … UNIQUE USING INDEX` (a catalog-only ACCESS EXCLUSIVE); (2) the child key is added `NOT VALID` (SHARE ROW EXCLUSIVE, no scan; from here every new or updated row is checked); (3) a separate file runs `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE: no read or write blocked) so the scan does not run inside the stronger locks. Nullable keys use `ON DELETE SET NULL (col)` (PostgreSQL 15+) so `tenant_id` is never nulled; a non-null key keeps the old key's action. The single-column key is NOT dropped in the same release (it is the fallback). Once its composite twin is VALIDATED both gates (`tests/integration/tenant-scoped-foreign-keys.integration.test.ts` and the catalogue gate, `hasValidatedCompositeTwin` in `scripts/lib/tenant-fk-catalogue.ts`) treat it as protected, so its ledger entry is deleted in the SAME change that adds the twin (a leftover entry fails, the ledger only shrinks), and dropping or un-validating a twin turns the gate red; the later drop of the single-column key needs no ledger change. A failed `VALIDATE` means a row names another tenant's parent: repair or null it as the table owner, never drop the key to get past it. Phase 1 is `sql/540`-`sql/542` (nine keys between modules: `awcms_abac_decision_logs.tenant_user_id`, `awcms_engagement_source_domains.tenant_domain_id`, `awcms_hr_attendance_corrections.workflow_instance_id`, `awcms_news_portal_ad_placements.media_object_id`, `awcms_omes_ai_egress_approvals.requested_by_tenant_user_id` and `.workflow_instance_id`, `awcms_omes_operation_requests.workflow_instance_id`, `awcms_visit_events.identity_id`, `awcms_visitor_sessions.identity_id`); the rollback of a phase is dropping its child keys (the single-column keys still protect against a missing parent), and the identity phase must be rehearsed on a restored production copy first (Step 0 above), since it touches far larger tables. `tests/integration/tenant-scoped-composite-fk-phase1.integration.test.ts` pins each key (validated, ON DELETE action, cross-tenant insert and update refused by the key itself). Phase 2 is `sql/780`-`sql/782` (the fifteen single-column keys of the comments module, 6, and the blog_content module, 9; all NO ACTION, all child columns already indexed, so no new index): `tests/integration/tenant-scoped-composite-fk-phase2.integration.test.ts` pins them and proves, against the real catalog, that dropping or un-validating any one turns the catalogue gate red. Phase 3 is `sql/700`-`sql/702` (ten single-column keys inside one module each: sync_storage 4 (`node_id` of `awcms_sync_inbox`, `awcms_sync_push_batches`, `awcms_sync_conflicts`, `awcms_object_sync_queue`), reporting 1 (`awcms_reporting_export_runs.scheduled_export_id`), theming 2 (`awcms_theming_tenant_state.active_version_id`, `awcms_theming_preview_sessions.version_id`) and profile_identity 3 (`awcms_profiles.merged_into_profile_id`, `awcms_profile_identifiers.profile_id`, `awcms_profile_entity_links.profile_id`); all NO ACTION, all child columns already indexed, so no new index; three parents gain `UNIQUE (tenant_id, id)` in `sql/700` and `awcms_profiles` already had one from `sql/174`): `tests/integration/tenant-scoped-composite-fk-phase3.integration.test.ts` pins them with the same mutation proof as phase 2. Phase 3 is expand-only: the single-column keys are not dropped. Phase 4 is `sql/703`-`sql/705` (three single-column keys inside one module each: identity_access 1 (`awcms_role_permissions.role_id`), email 1 (`awcms_email_delivery_attempts.message_id`) and omes 1 (`awcms_omes_jobs.operation_request_id`, the only SET NULL one: its twin is `ON DELETE SET NULL (operation_request_id)`); the other two are NO ACTION; all child columns already indexed, so no new index; two parents gain `UNIQUE (tenant_id, id)` in `sql/703` (`awcms_email_messages`, `awcms_omes_operation_requests`) while `awcms_roles` already had one): `tests/integration/tenant-scoped-composite-fk-phase4.integration.test.ts` pins them with the same mutation proof as phase 2, plus the `SET NULL (col)` behaviour. Of the phase-4 tables only `awcms_email_messages` and `awcms_email_delivery_attempts` are large: building the `sql/703` parent index holds a SHARE lock on `awcms_email_messages` for one table scan, and `sql/705`'s VALIDATE of the delivery-attempt key is the long scan (it blocks neither reads nor writes). Phase 4 is expand-only too: the single-column keys are not dropped, and the identity group and the workflow group are still to do (the identity group still needs the production-copy rehearsal). Phase 4 deliberately leaves out the two keys of the retired legacy table `awcms_access_assignments` (`role_id` and `tenant_user_id`): it is read-only history since `sql/103` (ADR-0079), and the ADR-0078 backfill leaves behind legacy rows that name a role or subject of another tenant (`tests/integration/access-policy-equivalence.integration.test.ts` pins that), so a composite key would be refused by its own VALIDATE on a populated database. They stay in the ledger with that reason; a reviewed cleanup of those rows has to be decided before they can move (open decision). Phase 5 is `sql/706`-`sql/708` (the whole domain-events group, four single-column keys inside the one domain_event_runtime module: `awcms_domain_event_deliveries.event_id` and `.replay_of_delivery_id`, `awcms_domain_event_replays.original_delivery_id` and `.replay_delivery_id`; all four are NO ACTION, read from the migrated catalog before writing the twins, and so are their twins; the nullable `replay_of_delivery_id` is deliberately NOT `SET NULL (col)` because its old key does not set null; all child columns already indexed, so no new index; two parents gain `UNIQUE (tenant_id, id)` in `sql/706`: `awcms_domain_events` and `awcms_domain_event_deliveries`): `tests/integration/tenant-scoped-composite-fk-phase5.integration.test.ts` pins them with the same mutation proof as phase 2 and runs the real delivery retention purge as `awcms_worker` to show its order and privileges are unchanged (the purge only deletes settled deliveries that no replay row and no replay child names; events and replays are never deleted, and foreign-key checks run as the table owner, so no role needs a new privilege). These are the two largest tables of the series: `sql/706` builds the parent index with a SHARE lock, so every domain-event append (and every delivery write) waits for one table scan. Its statements use `IF NOT EXISTS` so that an operator can pre-build the same-named index with `CREATE UNIQUE INDEX CONCURRENTLY` out of band and let the migration only attach the constraint; `sql/707` takes SHARE ROW EXCLUSIVE on the three tables for a catalog change only (the 5s `lock_timeout` rolls it back if a long writer is open, safe to rerun) and `sql/708`'s VALIDATE scans (blocking neither reads nor writes; run one by hand without the `statement_timeout` if it hits it). Phase 5 is expand-only too: the single-column keys are not dropped.
9. Writers of the lead tables outside the application (Issue #1674, `sql/721`). The deferred guard "a lead is in a converted stage if and only if it has a live conversion" (`awcms_crm_leads_conversion_consistency_guard`) is `SECURITY DEFINER`, owned by the NOLOGIN role `awcms_crm_lead_consistency`, and fires at COMMIT. It refuses (`42501`) a row whose tenant is not `app.current_tenant_id`, and an unset or empty setting. So EVERY session that writes `awcms_crm_leads` or `awcms_crm_lead_conversions` outside the application (an operator script, a superuser session, a migration with DML, a data-only restore) must `SELECT set_config('app.current_tenant_id', '<tenant uuid>', true)` inside the transaction, for the tenant of every row it writes, before it commits; otherwise the COMMIT fails closed. A restore needs the role `awcms_crm_lead_consistency` to exist in the target cluster first (a schema-less or globals-less restore must create it: `CREATE ROLE awcms_crm_lead_consistency NOLOGIN NOSUPERUSER NOBYPASSRLS`, then the grants of `sql/721`); a restore that replays the migrations gets it from `sql/721`. The same holds for the two lead INTAKE owner roles of the event dispatcher (`sql/720`, `sql/945`): `awcms_crm_lead_intaker` (website form) and `awcms_crm_lead_inbound_intaker` (inbound message, its own role) must each exist in the target cluster, NOLOGIN, NOSUPERUSER, NOBYPASSRLS, with no members, with exactly the column grants and RESTRICTIVE floors of their migration, and each must own its function (`awcms_crm_lead_website_intake`, `awcms_crm_lead_inbound_intake`); a globals-less restore creates them with `CREATE ROLE <name> NOLOGIN NOSUPERUSER NOBYPASSRLS` before the grants and ownership are restored, and `bun run security:readiness` ("Lead intake writers") must pass afterwards. Production must be PostgreSQL 17 or newer (the behaviour was tested on 18).
10. A policy in a migration numbered `983` or higher writes the session setting as a scalar subquery, `(SELECT current_setting('app.current_tenant_id')::uuid)`, not as a bare `current_setting(...)` (Issue #2003). A bare call is evaluated per row when the planner cannot fold it into an index condition (a large sequential scan: about 450 ms against about 115 ms per 2,000,000 rows in the measurement on #2003); with an index on `(tenant_id, ...)` the two forms are within noise. It is a performance rule, not a security one, and it applies to new migrations only: the existing policies are not rewritten (no mass `ALTER POLICY`), so two styles coexist. `bun run db:rls-policy-wrapper:check` warns (exit 0; `--strict` fails) about a new policy that does not follow it. Because `security:readiness` pins the deparsed tenant-isolation expression of every `FORCE` table (`CANONICAL_TENANT_ISOLATION_EXPRESSIONS`), the first table that uses the wrapper must add its `pg_get_expr` spelling to that list in the same PR, read from a throwaway database, not guessed.
