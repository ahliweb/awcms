🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](data-lifecycle.id.md)

# Data Lifecycle — operational and compliance guide

> **Document status (AWCMS, foundation-rebuild stage).** The
> `data_lifecycle` module below is a generic mechanism that on the
> `awcms-mini` base is already fully implemented (descriptor registry, the
> dry-run/archive/purge engine, legal hold, scheduled job, complete
> integration tests). In AWCMS, **there is no code implementation for this
> module yet**, and not a single high-volume table descriptor is registered
> because there is no ERP module yet producing tables of that kind. This
> document describes the **target architecture and contracts** that will be
> ported and extended with ERP descriptors once the finance/inventory/HR-
> payroll modules are built. Read any "already registered"/"already
> running" claim as a target specification, not as today's implementation
> status.
>
> **ERP-specific retention note.** Financial and payroll data on an ERP
> platform is generally subject to legal/tax retention periods that are far
> stricter and far longer than CMS content retention (e.g. the obligation
> to store transaction/tax/bookkeeping evidence under the KUP law and the
> related tax regulations, generally for years, often exceeding the typical
> 1-5 years for security audit logs). Every descriptor for a finance/payroll
> table (ledger entries, payroll records, tax invoice) has a
> legal minimum of **10 years from the end of the financial year** (4,018 days if it is
> expressed in days). Do not inherit the generic CMS/telemetry numbers from the base. The
> periods are in [ADR-0201 section 3](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md#3-retention-periods),
> the reasons in [`legal-basis-and-retention.md`](legal-basis-and-retention.md);
> both are the project's reading of the law, not legal advice.

The `data_lifecycle` module (`type: "system"`) — a registry of
module-contributed high-volume tables and a safe lifecycle engine
(retention, partitioning, archive, legal hold, purge). This document
focuses on the operational guide and the compliance mapping; the full
technical detail will live in
`src/modules/data-lifecycle/README.md` once this module is implemented.

## Module summary

The AWCMS technical base (`awcms-mini`) already has a pattern of several
resource-specific retention/purge jobs (audit log purge, analytics purge,
form-draft purge), each implementing its own retention/batching/audit.
`data_lifecycle` adds a **module-contributed registry** (a static code
contract declared by each owning module about its own high-volume tables)
plus a **safe lifecycle engine** (dry-run planning, bounded archive/purge,
legal hold) that operates through that contract — never directly against
another module's schema ("no shared-table write").

## Descriptor registry (target, ERP example)

Every owning module declares a `HighVolumeTableDescriptor` in its own
`module.ts` (the `dataLifecycle` array,
`src/modules/_shared/module-contract.ts`) — table name, tenant/cursor
columns, retention class + safety bounds, partitioning eligibility, archive
policy, deletion behaviour, legal hold applicability, mandatory indexes,
batch limits, and execution mode (`"delegated"` — an adopter of an existing
mechanism; `"generic"` — executed directly by this engine; or `"definer"` —
executed by this engine through two `SECURITY DEFINER` functions, for a table
the job role gets no right on). A `"generic"`
descriptor also states **which old rows may go** (`purgeableRows`: all, only some,
or none), because age does not tell whether a row is still in force
(Issue #2434; rules in the
[module README](../../src/modules/data-lifecycle/README.md)). Validated by
`bun run data-lifecycle:registry:check` (part of `bun run check`) and by
`security:readiness`'s `checkDataLifecycleRegistryValid`.

### Tables with no owning module ([ADR-0076](../adr/0076-infrastructure-tables-may-hold-lifecycle-descriptors.md))

A small number of tables are owned by **infrastructure** (`src/lib/`), not by
a module — deliberately, the same way the database and rate limit subsystems
are. Such tables have no `module.ts` to hold their descriptor, and
`ownerModuleKey` is not relaxed for them: relaxing it would make a module
descriptor that **forgot** to name an owner stop being an error and start
meaning "infrastructure".

Their descriptors live in
`src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry.ts`, use
`ownerPath` (a `src/lib/…/` directory) instead of `ownerModuleKey`, and MUST
be `executionMode: "delegated"` — the generic engine deletes on behalf of the
owning module, and these tables have none.

What keeps that registry from becoming a parking lot is not a written rule:
`data-lifecycle:registry:check` scans `src/` with `ownerOfFile()` — the same
function `modules:table-writes:check` uses — and rejects an infrastructure
descriptor for a table whose writer is a module, as well as for a table that
nobody writes to.

| Descriptor key      | Table                     | Owner                 | Mode        | Retention class     | Window                           |
| ------------------- | ------------------------- | --------------------- | ----------- | ------------------- | -------------------------------- |
| `edge_cache.purges` | `awcms_edge_cache_purges` | `src/lib/edge-cache/` | `delegated` | `operational_queue` | `done` 7 days, `failed` 180 days |

Its purge is run by `bun run edge-cache:purge` and honours legal holds over
`edge_cache.purges` like every other delegated adopter.

The descriptors below are **target ERP examples** (not registered in code
yet — there is no finance/inventory/HR-payroll module yet):

| Descriptor key                        | Table                                                                                                  | Owner            | Mode        | Retention class         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------- | ----------- | ----------------------- |
| `logging.audit_events`                | `awcms_audit_events`                                                                                   | `logging`        | `delegated` | `audit_security`        |
| `finance.ledger_entries`              | `awcms_ledger_entries`                                                                                 | `finance`        | `delegated` | `financial_record`      |
| `hr_payroll.compensation`             | `awcms_hr_compensation` (built)                                                                        | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.periods`                  | `awcms_hr_payroll_periods` (built)                                                                     | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.runs`                     | `awcms_hr_payroll_runs` (built)                                                                        | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_lines`                | `awcms_hr_payroll_run_lines` (built)                                                                   | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_events`               | `awcms_hr_payroll_run_events` (built)                                                                  | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_calculations`         | `awcms_hr_payroll_run_calculations` (built)                                                            | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.run_findings`             | `awcms_hr_payroll_run_findings` (built)                                                                | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.recovery_approvals`       | `awcms_hr_payroll_recovery_approvals` (built)                                                          | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.deduction_types`          | `awcms_hr_payroll_deduction_types` (built)                                                             | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.payout_accounts`          | `awcms_hr_payout_accounts` (built; after retirement: only never-paid accounts are purged, at 180 days) | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.payslips`                 | `awcms_hr_payslips` (built)                                                                            | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.payslip_notes`            | `awcms_hr_payslip_notes` (built)                                                                       | `hr_payroll`     | `delegated` | `financial_tax`         |
| `hr_payroll.rule_run_decisions`       | `awcms_hr_payroll_rule_run_decisions` (built)                                                          | `hr_payroll`     | `delegated` | `financial_tax`         |
| `integration.webhook_delivery_events` | `awcms_webhook_delivery_events`                                                                        | `integration`    | `delegated` | `operational_telemetry` |
| `data_lifecycle.data_lifecycle_runs`  | `awcms_data_lifecycle_runs`                                                                            | `data_lifecycle` | `generic`   | `operational_queue`     |

## Data retention (per descriptor)

Principle: **there is no single universal legal retention period** — each
descriptor declares its own retention class and safety bounds, mapped to that
table's specific business/compliance needs, not a generic number forced onto
all data. For AWCMS this means the `financial_record`/`payroll_record`
classes carry the legal minimum of the note above and are not copied from the base's inherited
`audit_security`/`analytics_telemetry` classes.

| Descriptor                            | Default (illustrative)                                                           | Safety bounds (min–max, illustrative) | Rationale                                                                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `logging.audit_events`                | 730 days                                                                         | 365–1825 days                         | Security/audit log: 1–5 years as needed — the midpoint of the range                                                                |
| `finance.ledger_entries`              | 10 years from the end of the financial year                                      | minimum 4,018 days                    | UU 8/1997 Pasal 11(1), KUP Pasal 28(11). Decided, not built                                                                        |
| `hr_payroll.*`                        | until 10 years after the end of the financial year in which the employment ended | minimum 4,018 days                    | Owner decision of 27 December 2026. Decided, not built (#1447)                                                                     |
| `integration.webhook_delivery_events` | 90 days                                                                          | 7–730 days                            | External integration telemetry (payment gateway/marketplace/logistics) — retention far shorter than the financial data itself      |
| `data_lifecycle.data_lifecycle_runs`  | 180 days                                                                         | 30–1825 days                          | The lifecycle execution history ITSELF is compliance evidence (ISO 27001/22301) — medium retention, archived before physical purge |

`retentionDaysOverride` (on-demand dry-run, `POST
/api/v1/data-lifecycle/dry-run`) is always clamped to the descriptor's
`[retentionMinDays, retentionMaxDays]` — an operator cannot force retention
outside the safety bounds declared by the table's owner, and **legal hold
still wins** over any override (see §Legal hold).

### Run histories, rollups and preview sessions (Issue #1397)

By the owner's decision of 31 December 2026 these rows have a period. It counts
from the column named; a legal hold on the descriptor or on the tenant stops the
purge.

| Descriptor                                | Kept     | Counted from                  | A row stays anyway                          |
| ----------------------------------------- | -------- | ----------------------------- | ------------------------------------------- |
| `site_search.index_runs`                  | 90 days  | `finished_at`                 | while the run is `running`                  |
| `sync_storage.sync_push_batches`          | 90 days  | `created_at`                  |                                             |
| `reporting.rebuild_runs`                  | 180 days | `completed_at`                | while the run is `running`                  |
| `reporting.reconciliation_runs`           | 180 days | `executed_at`                 |                                             |
| `domain_event_runtime.consumer_effects`   | 180 days | `applied_at`                  | while a delivery of that event to it exists |
| `domain_event_runtime.activity_daily`     | 730 days | `activity_date`               |                                             |
| `theming.preview_sessions`                | 7 days   | `expires_at`                  |                                             |
| `visitor_analytics.visitor_daily_rollups` | 730 days | `date` (by `analytics:purge`) |                                             |

- A sync node that sends a push batch again after 90 days is processed as new.
  Its inbox rows are deleted at 90 days too.
- `VISITOR_ANALYTICS_ROLLUP_RETENTION_DAYS` still sets the window of the daily
  totals; the default is 730.

**Deploy step for `sql/1430`: hold the purge until you have looked.** The first
run of the new release deletes everything older than the period, and nothing is
archived. Do this in order:

1. Pause the cron line that runs `data-lifecycle:archive-purge`
   (`deploy/cron/awcms.crontab` or `ops/awcms-jobs.crontab`), or the systemd timer
   or platform task that you set up for it, and let a running one finish.
2. Deploy the release and apply the migrations.
3. Run `bun run data-lifecycle:archive-purge --dry-run`, then read the counts for
   each tenant, with the tenant set (`app.current_tenant_id`):

   ```sql
   SELECT DISTINCT ON (descriptor_key) descriptor_key, eligible_count, held_count
   FROM awcms_data_lifecycle_runs
   WHERE run_type = 'dry_run'
   ORDER BY descriptor_key, created_at DESC;
   ```

4. Place a legal hold on what has to stay; a hold belongs to one tenant. To keep
   what a sync node sent, hold all three of `sync_storage.sync_inbox`,
   `sync_storage.sync_conflicts` and `sync_storage.sync_push_batches`, or the whole
   tenant. A hold on the first two does not keep the push batches.
5. Put the cron line back.

The database also refuses the worker's delete of a push batch younger than 90
days, and of an effect marker that is younger than 180 days or still has a
delivery (`sql/1430`, pinned by `security:readiness`).

### Removed content and configuration and revisions (Issue #1397)

By the owner's decision of 31 December 2026. A legal hold on the descriptor or on
the tenant stops the purge.

**Soft-deleted rows, 180 days after `deleted_at`.** A live or restored row has no
`deleted_at` and never goes. A purged row cannot be restored.

| Descriptor                                   | A removed row stays anyway                      |
| -------------------------------------------- | ----------------------------------------------- |
| `blog_content.blog_ads`                      | while an ad placement refers to it              |
| `blog_content.blog_menus`                    | while it has menu items                         |
| `blog_content.blog_terms`                    | while a post or a child term refers to it       |
| `blog_content.blog_redirects`                |                                                 |
| `blog_content.blog_templates`                |                                                 |
| `blog_content.blog_widgets`                  |                                                 |
| `blog_content.news_portal_ad_placements`     | while the legacy ad it was ingested from exists |
| `blog_content.news_portal_homepage_sections` |                                                 |
| `seo_distribution.redirects`                 |                                                 |
| `email.templates`                            |                                                 |
| `reporting.scheduled_exports`                | while one of its export runs exists             |
| `identity_access.auth_providers`             | while a sign-in or a restricted link refers     |
| `tenant_domain.tenant_domains`               | while a website source lists it                 |

The last two are definer purges (see below).

- **Other rows.** `blog_content.blog_revisions` keeps the newest 50 revisions of
  each post; an older one goes once it is also a day old. Revisions of pages all
  stay.
- **The secret of a removed SSO provider** is cleared in the same statement that
  removes the provider. `sql/1450` also clears it for providers removed earlier.
  Its row stays until the 180 days above have passed.
- **Three append-only histories are archived, then deleted** (owner decision of
  2 January 2027; it replaces the decision of 1 January 2027 to keep them
  forever). See "Append-only histories" below.
- **Kept by owner decision of 1 January 2027,** as exceptions to the 180 days:
  removed roles (`identity_access.roles`) and removed offices
  (`tenant_admin.offices`), which other records still name; a removed menu that
  still has items and a removed ad that still has placements. Every revision of a
  page is kept.
- **Module health checks, 90 days** after `checked_at`
  (`module_management.module_health_checks`, a definer purge). It is one global
  table with no tenant column, so it runs once per job run. No legal hold
  reaches it (see "Legal hold").
- Workflow history is not purged by this engine: it has its own job, and
  `sql/1480` set its period to 1,825 days (see "Workflow approval records").

**Deploy step for `sql/1450`: hold the purge until you have looked,** with the
same five steps as for `sql/1430` above. The first run deletes every row that was
removed more than 180 days ago and every post revision beyond the newest 50.
Applying the migration already destroys the stored secret of removed providers.
The database refuses the worker's delete of a live row or one removed less than
180 days ago, and of a revision that is among the newest 50 or belongs to a page.

Two limits to plan for:

- Between the migration and the rollout of the new code, or after a code
  rollback, removing an SSO provider that has a stored secret fails: the old code
  keeps the secret and the new check refuses that row. Nothing is changed; roll
  out the new code and remove it again.
- A legal hold on `blog_content.blog_posts` does not cover revisions. To keep
  them, hold `blog_content.blog_revisions` too, or the whole tenant.

### Definer purges (Issue #1397)

The rows of these tables are deleted through functions, not with a right of the
job role (`sql/1610`, `sql/1620`, `sql/1630`): removed SSO providers with their external
identity links and removed tenant domains (180 days after `deleted_at`) and
module health checks (90 days after `checked_at`).

| Table                        | Functions                                                              | Owner role                   |
| ---------------------------- | ---------------------------------------------------------------------- | ---------------------------- |
| `awcms_auth_providers`       | `awcms_auth_providers_retention_{count,purge,held_count,linked_count}` | `awcms_auth_provider_purger` |
| `awcms_tenant_domains`       | `awcms_tenant_domains_retention_{count,purge}`                         | `awcms_tenant_domain_purger` |
| `awcms_module_health_checks` | `awcms_module_health_checks_retention_{count,purge}`                   | `awcms_module_health_purger` |

- **No new right for the job role.** `awcms_worker` gets `EXECUTE` on the
  functions and nothing on the tables. Each owner role cannot log in and reads
  only the columns its functions compare. It deletes from its one table; the
  provider role also deletes from `awcms_external_identities`.
  `security:readiness` pins the functions and the roles.
- **The database holds the floor.** A function lowers any cutoff to at least 180
  or 90 days before now, deletes at most 1,000 rows per call, and the tenant
  functions refuse a call whose tenant is not the tenant of the session.
- **External identity links** (owner decision of 2 January 2027, `sql/1620`).
  The links of a removed provider are deleted with it, 180 days after the
  removal, measured on the provider. A link of a live provider or of another
  tenant cannot be deleted by these functions. A link to a removed provider
  could no longer sign anyone in: a removed provider cannot be restored, and a
  new one has a new id. One batch takes links first, then providers without a
  link.
- **What stays.** A removed SSO provider and its links stay while a sign-in
  request refers to the provider. A removed domain stays while a website source
  lists it.
- **Holds.** A legal hold on the descriptor or on the tenant stops the two tenant
  purges; for providers, that covers the links too. It is asked twice: by the
  engine under the tenant's retention lock, and by the purge function itself, so
  a direct call deletes nothing of a held tenant.
- **Identity data holds** (owner decision of 2 January 2027, `sql/1630`). The
  links are identity data, so any active hold on an `identity_access.*` key (for example `identity_access.sessions` or `identity_access.auth_providers`) or on the tenant
  keeps them, as it does for account erasure. A kept
  link keeps its provider. A provider without a link still waits only for a hold
  on `identity_access.auth_providers` or on the tenant. Such a hold is applied by
  the functions: the purge leaves the links, and the dry run counts them and
  their providers as held.
- A link of a person whose processing is restricted, or who asked for it, also
  stays ([ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md)),
  and so does its provider; the other links still go. A link whose identity is
  not found in the tenant stays. The other rows of these tables name a person
  only as the administrator who acted, and ADR-0203 holds for an actor only in
  the three archived histories.
- **Dry run.** `eligibleCount` holds providers and links, `linkedCount` the links
  among them, `heldCount` what a restriction or a legal hold keeps. The dry run
  of the scheduled job records the eligible and held counts, not `linkedCount`.
- **What a purge records.** The run record holds one purged count, providers and
  links together. The audit event of each batch also states the links deleted
  (`purgedLinkedCount`).
- `awcms_app` may run the functions too: it serves the dry-run API, and the job
  connects as it when `WORKER_DATABASE_URL` is not set. It also still holds its
  own `DELETE` on these tables (the default privileges of `sql/019`); the
  functions, their floors and their holds do not constrain that.
- A `NULL` cutoff is refused.

**Deploy step for `sql/1610`, `sql/1620` and `sql/1630`: hold the purge until you have
looked,** with the same five steps as for `sql/1430` above. The first run deletes
every provider removed more than 180 days ago with its external identity links,
every domain removed that long ago that nothing lists, and every health check
older than 90 days. Deleted links cannot be restored except from a backup. A
legal hold cannot keep health checks: copy what has to stay before you resume the
job.

Before you resume it:

- **Check the legal holds of every tenant.** List the active holds
  (`GET /api/v1/data-lifecycle/legal-holds?status=active`, or the Data Lifecycle
  screen). With `sql/1630` applied, a hold on the whole tenant or on an
  `identity_access.*` key (such as `identity_access.sessions` or
  `identity_access.auth_providers`) keeps these links, so no extra hold is needed
  for them.
- **Run the display-name backfill first if it is still pending**
  (`bun run identity-access:sso-jit-display-name:backfill`, then `--commit`). It
  finds the accounts of SSO first sign-ins through their links (see
  [`environments.md`](environments.md)).

### Append-only histories

| Descriptor                                         | Period   | Age from      |
| -------------------------------------------------- | -------- | ------------- |
| `identity_access.business_scope_assignment_events` | 730 days | `occurred_at` |
| `tenant_admin.tenant_status_transitions`           | 730 days | `created_at`  |
| `domain_event_runtime.event_replays`               | 180 days | `created_at`  |

`data-lifecycle:archive-purge` writes the due rows to JSONL, reads the file back
and compares its checksum. Only then it marks them (`archived_at`), records the
manifest as `verified`, and deletes marked rows. In the database (`sql/1590`):

- only `awcms_worker` can delete, and a restrictive policy lets it delete only a
  marked row past its period;
- the application role can read and insert. It cannot update or delete, and it
  cannot insert a row that is already marked.

A legal hold stops both the copy and the delete. **Without an archive store
nothing is copied or deleted**, and once rows are due the job ends `partial` and
names them. The store is there only when `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` is
set and the root holds a file named `.awcms-archive-store`, which the operator
creates. The job never creates that file, nor the root for these tables, so an
unmounted or wiped directory does not pass as the store. A write or a
verification that fails also deletes nothing.

The artifact is read back again right before the delete. A row marked by an
earlier run is deleted only if every manifest whose cursor range holds it still
verifies. A lost or changed file keeps its rows, the job ends `partial` and logs
`data_lifecycle.archive_cover_broken`. Restore the file from the backup; the next
run then deletes the rows.

The local adapter creates directories with mode 0700 and files with mode 0600.

What changes with the delete:

- Current state is not read from these tables: assignments are in
  `awcms_business_scope_assignments`, the tenant status in `awcms_tenants`.
- A replay record stops its deliveries from being purged. Once it is gone, a
  settled replay delivery can be purged. The dead-lettered original never is.
- The export of a person's data no longer holds the archived rows.
- The archive files are not erased by any job. By owner decision of 2 January
  2027 they are kept with no time limit for now.

**A processing restriction holds these rows too** (owner decision of 2 January
2027, [ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md)
section 7 point 12). From the request until it is refused, closed or lifted, a row
that names the person is neither copied nor deleted, whether the person acted or
was acted on:

| Descriptor                                         | Held by                                                         |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `identity_access.business_scope_assignment_events` | the account that acted, and the account whose assignment it is  |
| `tenant_admin.tenant_status_transitions`           | the operator who acted, restricted in the operator's own tenant |
| `domain_event_runtime.event_replays`               | the account that asked for the replay                           |

- The dry run and the run history count such rows as `heldCount`. Other rows of
  the same batch still go.
- The descriptor states it as `restrictionHolds`. The condition is in the job's
  statements only; the database policies of `sql/1590` do not ask.
- An operator belongs to the platform tenant. The job reads that tenant's
  restrictions under its own context and retention lock, for the accounts the
  rows name only. Accepted by the owner: through the dry run a tenant admin may
  be able to identify that a named platform operator has an open restriction
  request. No note and no reason is shown.
- An account that cannot be found keeps its row. An account whose erasure has
  completed does not.
- Archive files written before the request are not changed. A request recorded
  while an archive pass is running may still find the row copied; the row is not
  deleted.

**Deploy step for `sql/1590`.**

1. Create the archive root on persistent storage, back it up with the database,
   and put the marker file in it. With `ops/run-job.sh` the root has to be under
   `var/`, which is the mounted volume; the runner refuses the job otherwise. With
   the default data directory and job user:

   ```bash
   install -d -m 0700 -o 1000 -g 1000 /var/lib/awcms-jobs/data-lifecycle-archive
   install -m 0600 -o 1000 -g 1000 /dev/null \
     /var/lib/awcms-jobs/data-lifecycle-archive/.awcms-archive-store
   ```

   Then set `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH=./var/data-lifecycle-archive` for
   the job. The built-in default does not count, though this is the same value.
   The runner cannot tell whether the data directory itself outlives a reboot.

2. Deploy the release and apply the migrations.
3. Run `bun run data-lifecycle:archive-purge --dry-run`, read the counts of the
   three descriptors, and place a legal hold on what must stay.
4. Let the job run, then check that the manifests are `verified` and that the
   files are there.

### Financial records: 4018 days (Issue #1447)

By the owner's decision of 27 December 2026 (the project's reading of the law,
not legal advice) a financial record is kept 10 years counted from the end of the
financial year of its row, which is up to 4018 days. The `financial_tax`
descriptors of `hr_workforce`, `inventory` and `procurement` take that number as
minimum, default and maximum; nothing purges them. `tax.snapshots`, which the
generic purge does delete, takes it as minimum, with a default two days later
(4020) and a maximum of 4383; `sql/1130` refuses a delete unless both
`created_at` and `tax_date` are old enough. The registry refuses a
`financial_tax` descriptor of any module with a lower minimum or default. A
period that starts at another event, such as the end of an employment, is not
expressed by these numbers: `hr_workforce.employments` and `.employment_terms`
have no 4018-day ceiling, and a future purge has to compute their period.

### Legacy tables without a descriptor: review order (owner decision, 2026-11-20)

The table-coverage gate (`bun run data-lifecycle:table-coverage:check`) keeps a **shrink-only ledger** of tables that predate the descriptor rule (102 on 2026-11-20 per the audit of that date; recount with the gate before quoting a number). The owner decided the order in which that debt is reviewed:

1. **Tables with columns that hold personal data (PII) first**, because they carry the privacy exposure (Personal Data Protection Law, UU PDP; see §Compliance mapping). The first step is an inventory of which legacy tables hold personal data, taken from the schema and the existing subject-data classification, not guessed from names.
2. **The rest gradually, module by module**, as each module is next worked on.

Rules that do not change: the ledger can only shrink; no new gate is added for this; a reviewed table gets a descriptor with a written rationale, or a documented bounded-by-design or exclusion entry, in the same PR that removes it from the ledger. A review decides retention and does not delete production data. This note is a priority, not a compliance claim. Tracked by epic #1397.

## Automatic erasures and who is told

From 16 January 2027 a person has to be told before and after an automatic erasure
(PP 33/2026, article 87; the project's own reading, not legal advice, see
[`legal-basis-and-retention.md`](legal-basis-and-retention.md) CRM-4). By the owner's
decisions of 27 December 2026 three erasures lead to a message. The privacy policy names
all others with their exact period, and nobody gets a message about them.

| Erasure                                                             | Who is told                                                                  |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Profile without an account, 90 days after somebody deleted it       | The person, by e-mail, before and after (#2405)                              |
| Account, 90 days after its deactivation and after a person approves | The holder of the account, by e-mail, before and after (#2405)               |
| Lead: `crm_leads.leads` 365                                         | A product module sends both messages; `CrmLeadPort` names the people (#2378) |

The number behind a name is the default period in days; a tenant can change it within the
limits of the descriptor. **A new descriptor needs a decision about the notice, and then a
place in this list**: `tests/erasure-notices.test.ts` fails without it.

Named in the privacy policy only:

- **Visitors, customers and senders:** `visitor_analytics.visit_events` 90, `visitor_analytics.visitor_sessions` 395, `site_search.query_log` 30, `newsletter.subscribers` 30, `comments.abuse_events` 30, `comments.reply_subscriptions` 365, `comments.comments` 365, `comments.reports` 395, `website_engagement.submissions` 180, `telegram_engagement.inbound` 7, `telegram_engagement.messages` 30, `crm_follow_up.tasks` 365, `crm_follow_up.task_actions` 365, `crm_follow_up.notifications` 365, `omnichannel_inbox.conversations` 365, `omnichannel_inbox.activity` 365, `omnichannel_inbox.conversation_tags` 365, `omnichannel_inbox.notes` 365, `omnichannel_inbox.sla_summaries` 365
- **Accounts and employees:** `identity_access.public_form_challenge_burns` 1, `identity_access.password_reset_tokens` 7, `identity_access.passkey_challenges` 1, `identity_access.registration_requests` 90, `identity_access.invitations` 90, `identity_access.delegated_access_grants` 365, `identity_access.abac_decision_logs` 365, `identity_access.sessions` 30, `identity_access.mfa_challenges` 30, `identity_access.session_handoff_codes` 30, `identity_access.oidc_auth_requests` 30, `email.test_recipients` 180, `reporting.export_runs` 1, `form_drafts.form_drafts` 30, `push_delivery.subscriptions` 180, `hr_workforce.attendance_location_evidence` 90, `hr_workforce.group_aggregates` 90, `hr_commission.intents` 30, `telegram_delivery.bindings` 90, `telegram_delivery.link_codes` 1
- **Logs, queues, records of erasures and other copies:** `logging.audit_events` 730, `domain_event_runtime.deliveries` 120, `domain_event_runtime.idempotency_keys` 30, `domain_event_runtime.events` 120, `sync_storage.object_sync_queue` 90, `sync_storage.sync_inbox` 90, `sync_storage.sync_conflicts` 90, `email.delivery_attempts` 30, `email.messages` 90, `email.provider_events` 90, `media_library.news_media_objects` 180, `media_library.news_media_purge_tombstones` 30, `data_lifecycle.executed_erasures` 400, `data_lifecycle.erasure_notices` 2555, `data_lifecycle.subject_requests` 2555, `tax.snapshots` 4020, `push_delivery.messages` 30, `push_delivery.delivery_attempts` 30, `whatsapp_delivery.messages` 30, `whatsapp_delivery.delivery_attempts` 30, `whatsapp_delivery.service_windows` 2, `whatsapp_delivery.webhook_receipts` 8, `whatsapp_delivery.media_requests` 8, `telegram_delivery.messages` 14, `telegram_delivery.delivery_attempts` 14, `social_publishing.publications` 730, `social_publishing.jobs` 730, `social_publishing.attempts` 730

No notice, because nothing about a person is erased automatically:

- **Records about systems and pages; some name the administrator who acted:** `data_lifecycle.data_lifecycle_runs` 180, `seo_distribution.not_found_observations` 30, `site_search.index_failures` 90, `omes_control.health_snapshots` 30, `omes_control.jobs` 60, `omes_control.audit_projections` 730, `omes_control.servers` 365, `omes_control.enrollments` 30, `omes_control.deployments` 180, `omes_control.operation_requests` 60, `omes_control.backup_snapshots` 90, `omes_control.worker_nonces` 1, `sync_storage.sync_node_nonces` 1, `omes_control.worker_results` 730, `omes_control.ai_privacy_posture` 730, `omes_control.ai_egress_approvals` 730, `omes_control.hermes_orchestration_trees` 30, `omes_control.hermes_orchestration_events` 90, `omes_control.repository_progress_config` 365, `omes_control.repository_progress` 30, `site_search.index_runs` 90, `sync_storage.sync_push_batches` 90, `reporting.rebuild_runs` 180, `reporting.reconciliation_runs` 180, `domain_event_runtime.consumer_effects` 180, `domain_event_runtime.activity_daily` 730, `theming.preview_sessions` 7, `visitor_analytics.visitor_daily_rollups` 730, `blog_content.blog_ads` 180, `blog_content.blog_menus` 180, `blog_content.blog_terms` 180, `blog_content.blog_redirects` 180, `blog_content.blog_templates` 180, `blog_content.blog_widgets` 180, `blog_content.news_portal_ad_placements` 180, `blog_content.news_portal_homepage_sections` 180, `seo_distribution.redirects` 180, `email.templates` 180, `reporting.scheduled_exports` 180, `identity_access.auth_providers` 180, `tenant_domain.tenant_domains` 180, `module_management.module_health_checks` 90, `blog_content.blog_revisions` 1, `identity_access.business_scope_assignment_events` 730, `tenant_admin.tenant_status_transitions` 730, `domain_event_runtime.event_replays` 180 (the last three after a copy in the archive)
- **No job erases it; a person may delete some of it on a screen:** `tenant_admin.tenants` 4018, `blog_content.blog_institutions` 365, `blog_content.blog_post_institutions` 365, `blog_content.blog_posts` 365, `blog_content.blog_pages` 365, `inventory.movements` 4018, `inventory.low_stock_signals` 3650, `inventory.locations` 3650, `inventory.settings` 3650, `inventory.balances` 4018, `procurement.documents` 4018, `procurement.document_lines` 4018, `procurement.document_movements` 4018, `procurement.document_events` 3650, `procurement.suppliers` 3650, `procurement.supplier_labels` 3650, `procurement.supplier_identifiers` 3650, `procurement.settings` 3650, `hr_workforce.employments` 4018, `hr_workforce.employment_terms` 4018, `hr_workforce.shift_templates` 3650, `hr_workforce.shift_assignments` 4018, `hr_workforce.attendance_events` 4018, `hr_workforce.attendance_corrections` 4018, `hr_workforce.geofences` 3650, `hr_workforce.geolocation_notices` 3650, `hr_workforce.geolocation_notice_acknowledgements` 4018, `hr_workforce.geolocation_settings` 3650, `hr_workforce.settings` 3650, `whatsapp_delivery.consents` 3650, `whatsapp_delivery.suppressions` 3650, `booking.settings` 1095, `booking.resource_pools` 1095, `booking.resources` 1095, `booking.resource_units` 1095, `booking.service_offerings` 1095, `booking.schedules` 1095, `booking.schedule_exceptions` 1095, `booking.resource_blocks` 1095, `booking.reservations` 1095, `booking.reservation_items` 1095, `booking.resource_allocations` 1095, `booking.staff_assignments` 1095, `booking.reminder_intents` 1095, `booking.reservation_events` 1095, `hr_commission.intake_settings` 1095, `hr_payroll.compensation` 4018, `hr_payroll.payout_accounts` 4018, `hr_payroll.periods` 4018, `hr_payroll.runs` 4018, `hr_payroll.run_lines` 4018, `hr_payroll.run_events` 4018, `hr_payroll.run_calculations` 4018, `hr_payroll.run_findings` 4018, `hr_payroll.recovery_approvals` 4018, `hr_payroll.deduction_types` 4018, `hr_payroll.rule_run_decisions` 4018, `hr_payroll.payslips` 4018, `hr_payroll.payslip_notes` 4018, `hr_payroll.settings` 3650, `telegram_delivery.settings` 3650, `crm_leads.contact_link_evidence` 3650, `telegram_engagement.endpoints` 3650, `telegram_engagement.contacts` 3650, `telegram_engagement.consents` 3650, `omnichannel_inbox.tags` 365, `omnichannel_inbox.sla_policies` 365, `identity_access.roles` 180, `tenant_admin.offices` 180 (kept forever whatever the number says)

An identifier that was deleted on its own, without its profile, is also erased after 90
days. No code deletes one like that today, so there is no notice for it.

### The e-mails about a deleted profile

- `data-lifecycle:erasure-notices:queue` runs daily and writes to people from 7 days
  before the date. The erasure waits at least 72 hours after the e-mail was queued; the
  database refuses it earlier (`sql/1191`). The second e-mail is queued in the
  transaction that erases.
- The database holds the 72 hours from the moment an e-mail was queued. It sees itself
  that there is no address, that the organization is not active, or that the profile is
  an organization. That an address is blocked or that e-mail is off is the word of the
  job.
- **Queued is not delivered.** An e-mail that bounces does not stop the erasure.
- Somebody who cannot be told is erased on time, and the reason is counted: no e-mail
  address, an address blocked by an administrator, a complaint or a hard bounce, e-mail
  switched off (`EMAIL_ENABLED`), or an organization that is not active. Each run asks
  again. An unsubscribe does not stop these e-mails. The job warns when nobody of a run
  was told because e-mail is off. There is no other switch.
- The profile of an organization is no person: it gets no e-mail and is counted as
  `not_a_person`.
- An administrator cannot cancel a queued notice. To stop an erasure, restore the profile
  or place a legal hold. A notice counts also after a long hold: when the hold ends, the
  erasure can follow on the next run, without a new e-mail.
- The texts are fixed in the code, in English and Indonesian, and use the language of the
  organization. They name the contact of the site profile. Without one they name only the
  organization, and `security:readiness` warns. They do not name the person.
- **No first e-mail after the erasure.** If the first e-mail still waits when the profile
  is erased, it is cancelled in the same transaction. This happens when e-mail was
  switched off after the e-mail was queued, or when the provider refused it again and
  again. The erasure is then on time, but the person was not told before it. The second
  e-mail is cancelled when it still waits 7 days after the erasure. An e-mail that is
  being sent at that moment is left to the next run. If that attempt fails, the e-mail can
  still go out before that run. The runs count both, and
  `security:readiness` counts what still waits after 7 days.
- **The address leaves the mail queue.** Once a profile is erased and an e-mail was sent,
  was cancelled or has failed for good, address and variables are overwritten with
  `[erased]`. The sweep and the job that tells people both do it, so one of them is
  enough: at the latest one day after the e-mail was sent, on the daily schedule.
  `security:readiness` warns after 7 days. A legal hold on `email.messages` or on the whole
  organization keeps address and variables until it ends. What stays: the
  keyed hash of the address, with the row, until the queue is purged (90 days), and the
  notice record without name and address (2,555 days). A bounce that arrives after the
  address was removed is not matched to the e-mail any more.
- A person who is restored after the first e-mail gets no second one, and no e-mail that
  says the erasure is off.
- After a restore from a backup, somebody told after that backup is told again, and the
  72 hours start again.
- **Turn on both jobs together.** They are commented out in the generated crontab; read
  `--dry-run` of each first. Both need `EMAIL_RECIPIENT_HASH_KEYS` when
  `EMAIL_ENABLED=true`.

### The e-mails about an inactive account

The rules above hold here too, with these differences:

- `data-lifecycle:account-erasure-notices:queue` runs daily and writes to people from 7
  days before the 90 days end. It is on by default (owner decision of 29 December 2026), because
  the erasure needs a person who approves it and the approval needs the notice. While it
  does not run, no retention proposal can be approved at all.
- **The first run e-mails the whole backlog** of accounts inactive for 83 days or more, at
  most 5,000 per tenant and the rest on later runs. E-mail cannot be recalled: read
  `--dry-run` per production tenant before you install the crontab.
- **The approval waits, not a job.** Somebody can approve the proposal at the earliest 72
  hours after the e-mail was queued. An earlier approval answers `409
ERASURE_NOTICE_PENDING` and erases nothing; `/admin/subject-requests` shows from when
  each proposal can be approved. The database holds this rule (`sql/1193`), so an older
  release cannot approve without the notice either. The database guards the approval, not
  the single writes of the erasure that follows it.
- The second e-mail is queued in the transaction of the approval. The approval also
  cancels the first e-mail of that account if it still waits, and removes the address from
  it. The daily job does the rest.
- Somebody who could not be told can be approved without a wait. When an address works
  again by then, the approval waits until the next run has told the person.
- The e-mail goes to the login of the account. When that is no e-mail address, it goes to
  the best e-mail address of the profile.
- The language is the one the person chose for the admin screens, else that of the
  organization.
- Nobody is told while no erasure can follow: the last administrator, an account under a
  legal hold that reaches the class, and an account whose proposal was rejected in the same
  deactivation.
- An account that is active again and deactivated later starts anew, with a new e-mail.
- **A request of the person herself** (`origin` `manual`) is no automatic erasure. It sends
  neither e-mail and does not wait. A first e-mail that waits at that moment is cancelled.
- `security:readiness` warns when an account is due and nobody tried to tell its holder.
- After a restore from a backup that still holds the proposal open, `erasures:replay`
  erases the account, writes to nobody and leaves the proposal open. A person approves it
  again (step 7 of [`restore-drill.md`](restore-drill.md)).

## Which tenants a retention job walks (Issue #1939)

The owner's retention policy (epic #1397, decision of 10 December 2026) has no
tenant-status exception: a suspended or inactive tenant still holds personal
data, and that data ages past its window like any other tenant's. A retention
job therefore enumerates **every** tenant, whatever its `status`, through
`fetchRetentionTenants` (`src/lib/jobs/batching.ts`) or a plain
`SELECT id FROM awcms_tenants`. What bounds a sweep is its own retention
predicate, the database retention floor, and the legal hold guard (a held
tenant or descriptor is still skipped), never the tenant's status. Offboarding
and tenant deletion remain a separate path. Dispatch, expiry and reconciliation
jobs keep `fetchActiveTenants`: there is nothing to deliver for a tenant that is
off.

| Job                                                                                                                                                                                                                    | Tenants                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `audit-log:purge`, `comments:retention`, `email:queue:purge`, `form-drafts:purge`, `sync:objects:purge`, `push:queue:purge`                                                                                            | All (was `active` only before Issue #1939)                               |
| `visitor-analytics:purge`, `data-lifecycle:archive-purge`, media registry purge (step of `news-media:reconcile`)                                                                                                       | All (was `active` only before Issue #1939)                               |
| `data-lifecycle:retention-anonymization-propose`, `data-lifecycle:retained-profile-anonymization`, `data-lifecycle:erasure-notices:queue`, `data-lifecycle:account-erasure-notices:queue`, `crm-leads:retention-sweep` | All                                                                      |
| `sync:retention:purge`, `domain-event-*:purge`, `crm-follow-up:retention-purge`, social/telegram/whatsapp queue purges                                                                                                 | All (own `SELECT id FROM awcms_tenants`)                                 |
| `workflow:purge` (dedicated role `awcms_workflow_purge`, off until the owner enables it)                                                                                                                               | All (`fetchRetentionTenants`)                                            |
| `edge-cache:purge`, the OAuth state sweep of `channel-accounts`                                                                                                                                                        | `active` only, on purpose: delivery or handshake state, no personal data |

`tests/retention-tenant-coverage.test.ts` classifies every purge, retention,
anonymisation and sweep entrypoint under `scripts/`: a new one that is not
listed there, or one that reads only `active` tenants without a written reason,
fails the suite.

### Workflow approval records (Issue #1818, ADR-0185)

`awcms_workflow_*` rows are kept 1,825 days after the instance completes (longer
for a governed resource type; owner decision of 1 January 2027 on Issue #1397,
`sql/1480`, amending the 24 months of ADR-0185) and are then removed WHOLE, never table by table,
by `awcms_workflow_purge_instance`, a definer function bound to a NOLOGIN owner
role; the generic engine cannot express "this whole tree or none" nor the
referencers an instance still has. The scheduled caller is `workflow:purge`
(`scripts/workflow-purge.ts`): it connects as its own role, walks every tenant,
takes the tenant's shared retention lock before each purge so a legal hold
created meanwhile is honoured, purges one instance per transaction through a
keyset cursor and writes one audit row per batch; then it purges delegations
1,825 days after they ended, once no surviving decision cites them (S4). A legal
hold released less than 30 days ago still holds both (owner decision of 17
December 2026). **It ships off**: a dry run
unless `--commit` and `WORKFLOW_PURGE_ENABLED=true` are both present, and its
crontab line is commented out. The owner enables it per environment after
reading a dry-run report; until then the retention ledger entries of the six
workflow tables stay where they are. See
`src/modules/workflow-approval/README.md` for the slices (S3 and S4 shipped here,
S5 enablement remains).

## Subject-access export and the idempotency store (Issue #2417)

The export of a data subject (`POST /api/v1/data-lifecycle/subject-requests/export`)
stores a receipt without content for its `Idempotency-Key`: record ids, never a
row. A replay reads the rows again and shows their current values, so an erased
value does not come back; see [ADR-0094](../adr/0094-a-data-subject-is-answered-per-tenant.md).
A replay is recorded as a disclosure (`replay: true`), and a table whose rows
carry no `id` is named under `withheld`. `sql/1170` deletes the answers stored
before this change and refuses rows in this scope from then on.

## Requests to restrict processing (Issue #2403)

A person may ask that their data is only stored and no longer used. The rules are in
[ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md)
(accepted). The screen is the section "Restrictions of processing" on `/admin/subject-requests`
(it also needs `data_lifecycle.subject_request.read` to open); the API is under
`/api/v1/data-lifecycle/processing-restrictions`.

- **Recording for a person:** use "Record a restriction request" in the user list or the
  workforce list. It opens the form with the profile id filled in; it needs `create`.
- **The mark "Processing restricted"** shows on those two lists to whoever may see the row.
  It is a yes or no, with no note and no reason, and it appears once a request is applied.
- **Reading the requests is recorded** as a sensitive read
  (`sensitive_read.processing_restriction`), on the screen and through the API, because the
  note and the reasons are free text. Names show only with
  `profile_identity.profile_management.read`.

| Step                    | Call                                       | Permission `data_lifecycle.processing_restriction.` |
| ----------------------- | ------------------------------------------ | --------------------------------------------------- |
| Record the request      | `POST …` with `profileId`, when, a note    | `create`                                            |
| Decide                  | `POST …/{id}/decide`: apply, refuse, close | `approve`                                           |
| Say the person was told | `POST …/{id}/informed`                     | `approve`                                           |
| End it                  | `POST …/{id}/lift`                         | `release`                                           |
| Look                    | `GET …`, what is overdue first             | `read`                                              |

- **No role gets these permissions by itself.** Give them to a role first. Without
  somebody who can decide, a request only waits.
- **Two clocks of 72 hours:** from the receipt to the decision, and from the decision until
  the person was told. A late request stays marked as late.
- **Read `coverage` in the answer.** Lines with `asks: false` do not stop by themselves.
  Stop them by hand, or name them in `continues` with the ground.
- **Stops by itself:** the location verdict at a clock-in (the clock-in is still recorded),
  and the purge of old location verdicts, which waits from the moment of the request.
- **Automatic erasures stop by themselves too** (#2463), from the moment of the request:
  the notice and the proposal for an inactive account, the approval of a proposal that
  already waits, and the erasure of a deleted profile without an account. They go on with
  the first run after the request is refused, closed or lifted. Do not reject a waiting
  proposal: a rejected proposal is not made again for the same deactivation. The job output
  does not count the people who wait; `GET …` shows the open restrictions.
- **Old Telegram, push, WhatsApp and email rows stay too** (#2463), from the moment of the
  request: finished messages, their delivery attempts, ended Telegram bindings and disabled
  push subscriptions. **Telegram link codes are still deleted.** Email
  messages and their attempts are matched by address: they stay when they went to a login
  identifier or an email identifier of the person. Mail to an address the person no longer
  has is not found, and mail to a shared address is kept longer. Email provider events and
  test-send recipients are still purged by age. WhatsApp rows that hold only a number or a hash of one (a message without a
  profile, service windows, webhook receipts, media requests) are not matched here and are
  still purged. Expiry of waiting messages goes on. If you need evidence that is not covered here, place a legal hold.
- **Visits and comments of an account stay too** (#2463), from the moment of the request:
  `analytics:purge` (and the on-demand purge) neither deletes, clears nor anonymizes the visit
  events and sessions that name the account, and `comments:retention` keeps the author fields
  of the registered author's comments. Anonymous visits and comments, reply subscriptions,
  abuse reports and the daily totals name no account and are not covered. The public visit
  beacon records no account today, so the visits it collects are purged by age. Rows the
  person's own erasure already marked `[erased]` are not held. There is no database floor
  for these tables. When the
  question fails, the visit purge rolls back that tenant and goes on with the others; the
  comment job stops.
- **Subscriptions, records, commission requests and leads stay too** (#2463), from the moment
  of the request. `data-lifecycle:archive-purge` keeps newsletter subscriptions at the person's
  address, their erasure notices, and the records of the data-subject requests about their
  account. Those records are archived only once they may go, and are not held after the
  account's erasure has completed (ADR-0203 section 7 point 8).
  `hr-commission:intents:post` keeps their settled intake requests.
  `crm-leads:retention:sweep` and the notice before it leave out a lead linked to their
  profile, and `crm-follow-up:retention:purge` keeps its tasks. Link a lead to the profile if
  it has to be held, or place a legal hold. When the question fails, that job deletes nothing
  and reports the failure.
- **Access, tenant status and event replay history stays too** (#1397), from the moment of the
  request, whether the person acted or was acted on. See "Append-only histories" above.
- **Out of scope** (ADR-0203 section 7 point 9): rows that are not tied to a person without a
  new identity rule are still deleted by age. These are rows with only a phone number or a
  hashed or encrypted number or address, email provider events and test-send recipients,
  anonymous visits and comments, chat contacts and conversations without a profile, leads
  without a link, and technical logs and queues. Place a legal hold when you need them; it
  covers a whole table.
- **Also out of scope, for another reason** (point 10): delegated access grants, workflow
  instances and history (the three archived histories are not, see "Append-only histories"). They name accounts, but they are records of authority and of who
  acted, not data about that person. A legal hold on the table's lifecycle descriptor keeps
  them; a table without a descriptor needs a tenant-wide legal hold.
- **When the restriction question fails** in one of the three message, visit and comment jobs (for example a missing
  grant), the whole pass of that tenant is rolled back: nothing is deleted, and for Telegram
  and WhatsApp the expiry of waiting messages, the clearing of their content and the ending
  of Telegram bindings are undone too. The job stops, so later tenants are not processed in
  that run. Fix the cause and run the job again.
  In the email job the same failure rolls back the whole pass of that tenant (provider
  events and test-send recipients included), the output counts it in `failedTenants`, and
  the other tenants still run.
- **Form drafts, invitations and registration requests of an account stay too** (#2463),
  from the moment of the request: `form-drafts:purge` keeps the drafts the account created
  (they are still marked `expired` when due), and `data-lifecycle:archive-purge` keeps the
  invitation the account accepted and the approved request it was created from. An
  invitation nobody accepted and a request without an account hold only an address. They
  stay when it is a login or email identifier of the restricted person. A row for an address
  the person no longer has is purged by age, and a row for a shared address is kept longer;
  place a legal hold when you need one that is missed.
  Invitations and requests of an account whose erasure has run are not held. There is no
  database floor for these three tables. When the question fails, `form-drafts:purge`
  deletes nothing for that tenant and stops with an error, so later tenants are not
  processed in that run, and the archive and purge job reports
  the failed descriptor.
- **Not in the note or the reasons:** health data and other details that the decision does
  not need. These texts are part of the person's export.
- **After a restore** a restriction requested or applied after the backup is gone until
  `erasures:replay` repeats it from the list beside the backups
  ([ADR-0210](../adr/0210-a-restore-repeats-opt-outs-and-processing-restrictions.md)). The
  repeat covers all processing; where the person let something go on, lift it and record a
  new restriction.

## Legal hold

`awcms_data_lifecycle_legal_holds` (RLS FORCE, tenant-scoped).
Fields: `descriptorKey` (nullable = tenant-wide), `scopeDescription`,
`reason` (required, minimum 10 characters), `authorityReference` (required —
the court/regulator/tax authority letter number), `authorityMetadata`
(jsonb, non-secret), `status` (`active`/`released`), `startsAt`/`endsAt`
(informational — `endsAt` does NOT automatically release the hold, see
below), `requestedBy`/`approvedBy`, `releasedBy`/`releasedAt`/`releaseReason`.

**Precedence cannot be bypassed**: an active hold (tenant-wide or targeting
a specific descriptor) makes ALL eligible rows on that descriptor be
reported as `held`, not `purgeable` — checked in `planLifecycleDryRun`
BEFORE any archive/purge branch, and even an aggressive
`retentionDaysOverride` cannot open a purge path. The `legalHold.applicable`
field on the descriptor is pure documentation metadata (whether this data
class plausibly makes sense to hold) — **not** a technical gate; a real hold
record always applies regardless of that field's value (which prevents an
owning module from declaring its own table "hold not applicable" to escape).
For financial/payroll data this legal hold is the relevant mechanism when a
tax audit or an employment dispute requires preserving data beyond routine
retention.

**A global table is outside holds.** A hold belongs to one tenant, and a
`scope: "global"` table has no tenant. A new hold that names a global descriptor
with `legalHold.applicable: false` (`module_management.module_health_checks`,
`identity_access.public_form_challenge_burns`) is refused with `400`, and the
screen does not offer it. A tenant-wide hold does not reach such a table either:
copy what has to stay.

**Default-deny release**: `data_lifecycle.legal_hold.create` and
`data_lifecycle.legal_hold.release` are SEPARATE permissions — a role that
can create a hold cannot automatically release it. Release requires a
`releaseReason` (≥10 characters), an explicit permission, an
`Idempotency-Key`, and a `critical` audit. A hold whose `endsAt` has already
passed STAYS `active` until an explicit release action — preventing a hold
from "silently expiring" while the protected data is still legally relevant.

**The register cannot be edited or erased by the runtime role** (Issue #1918, `sql/710`, a gate for ADR-0185 S5): every purge and anonymisation path consults `awcms_data_lifecycle_legal_holds`, so a floor that rested on a row `awcms_app` could write would be no floor. `awcms_app` holds `SELECT`, `INSERT` and `UPDATE` and no `DELETE`, and three row triggers make the table a state machine that binds every role, the owner and a superuser included: `BEFORE DELETE` refuses outright (a hold is released, never erased); `BEFORE INSERT` requires a hold to be born `active` with no release stamp and stamps `created_at`/`updated_at` from the database clock; `BEFORE UPDATE` lets an `active` hold move only to `released`, changing only `status`, `released_by`, `released_at`, `release_reason` and `updated_at` (so `descriptor_key`, `starts_at`, `ends_at` and the rest of the scope cannot be moved), and stamps `released_at` from the database clock (`clock_timestamp()`; the value the writer sent is ignored, so a release can be neither back-dated nor future-dated); a `released` hold is final (no revival, no rewritten stamp). **Extending a hold means creating the new hold FIRST and only then releasing the old one**: there is no edit of `ends_at`, and releasing first would leave a window in which the data is not frozen. `security:readiness` pins the three trigger bodies exactly, the exact trigger set of the table and the `awcms_app` grant matrix, and probes the behaviour in a rolled-back transaction as `awcms_app` (`checkLegalHoldIntegrity`). Not covered: the triggers do not fire under the operator path `session_replication_role = replica`, and `TRUNCATE` is not a row event (a superuser or the table owner can still `TRUNCATE`).

### A hold and a subject erasure

Approving an erasure request is refused as a whole (`409 ERASURE_BLOCKED`)
when a hold covers a table in which the erasure would write a row of the
person:

- a table with a lifecycle descriptor is kept by a hold that names it;
- a table without one is kept by a hold on any descriptor of its module, so a
  hold on an `identity_access.*` descriptor also keeps the accounts, identities,
  external identities, machine credentials and authentication policies, and a
  hold on a `crm_leads.*` descriptor the contact reveal budgets. Everybody has an
  account, so a hold on any `identity_access.*` descriptor refuses every full
  erasure request in the tenant until it is released;
- a tenant-wide hold keeps every table.

Nothing is erased, the refusal is audited with the holds that caused it, and
the request stays pending so it can be approved after the release. A caller who
may read the hold register gets the descriptor keys in `error.details`. The
holds are read under the same per-tenant retention lock that the erasure keeps
until it commits, so a hold placed at the same time wins. A row that appears in
a held table while the erasure runs rolls the whole erasure back.

The modules of these tables declare no lifecycle descriptor, so no hold can
name them today; only a tenant-wide hold keeps them. This includes the profile
tables of `profile_identity`:

- `awcms_channel_account_assignments`
- `awcms_profile_entity_links`
- `awcms_profile_identifiers`
- `awcms_profiles`

The scheduled paths read holds too: an account proposal is not executed while a
tenant-wide or `identity_access.*` hold is active (ADR-0184), and the
unowned-profile job does nothing under a tenant-wide hold (ADR-0188). Both also
honour `profile_identity.*`, which no hold can name today.

**A limit: the chat id of an ended Telegram staff binding.** A binding that ends, hold or not, keeps the row, `chat_hash`, `chat_masked`, its times and its reason. The encrypted chat id is removed at that moment: the schema lets an ended binding hold none (`sql/216`, [ADR-0140](../adr/0140-telegram-delivery-adapter-ops-staff-alerts-only.md)).

### A hold and a retention sweep are serialized per tenant (Issue #1938)

Before this, a sweep asked the legal hold guard and then ran its `DELETE` or `UPDATE` as a separate statement under READ COMMITTED, so a hold that **committed in between** was missed for that batch, and a deletion or an anonymisation cannot be undone (audit finding L4 of PR #1936). The window was milliseconds wide; the hold exists to stop exactly that act, so it is closed rather than argued about.

**The protocol** is one transaction-scoped advisory lock per tenant (`src/lib/database/tenant-retention-lock.ts`), in two modes:

- **Shared**: every sweep takes it at the start of the transaction that performs the hold check **and** the mutating statement, and keeps both in that one transaction. The guard (`legalHoldGuardPortAdapter.isDescriptorHeld`) takes it for the rest of the transaction before it reads the holds, so a sweep that asks the guard cannot forget it; the three sweeps whose check lives inside a SQL function (`awcms_crm_lead_retention_sweep`, `awcms_anonymize_retained_profiles`, and the checker's re-check `awcms_retention_anonymization_eligible`) take it in their TypeScript wrapper, ahead of the statement. Shared locks do not conflict, so sweeps of different jobs and descriptors of the same tenant run concurrently.
- **Exclusive**: `createLegalHold` takes it before the `INSERT`. It waits for every in-flight sweep batch of that tenant to finish, and blocks new batches until the hold commits; from then on every new batch reads the hold. A batch that was already running began before the hold existed.

The lock is a statement of its own ahead of the read, so the hold read (and then the `DELETE`) takes a fresh READ COMMITTED snapshot after the lock was granted. **Releasing a hold takes no lock** (it only allows more, and the next batch sees it); there is no operation that widens a hold (a hold is created once and released once, and extending one means creating the new hold first), so creation is the only writer that needs the exclusive form. Dry runs and previews are read-only and need no lock for correctness (the guard still takes it, harmlessly).

**Key.** Two `int4`: the namespace `890_417_234` and `hashtext(<tenant uuid>::text)`. It is a different key space from the migration lock (one `bigint`), from the job runner (`JOB_LOCK_NAMESPACE` `890_417_233`) and from the module locks (`hashtextextended`, one `bigint`), so none of them can collide with it. The tenant id is canonicalised through `::uuid::text`, so upper- and lower-case spellings name the same lock. Two tenants whose hashes collide merely serialize, which is harmless.

**Worst-case wait.** A hold creator waits for the transactions that were already in flight when it asked, and it gives up after ITS OWN statement timeout (the lock is one statement, so `DATABASE_STATEMENT_TIMEOUT_MS`, 15 s by default): then `createLegalHold` throws `LegalHoldLockTimeoutError` and `POST /api/v1/data-lifecycle/legal-holds` answers **`503 LEGAL_HOLD_RETENTION_BUSY` with `Retry-After: 5`**. The hold is not created, nothing is recorded (not even the idempotency key), and the caller retries with the same `Idempotency-Key`. What the creator can be waiting for, by holder:

- A usual sweep batch: one bounded batch (a `LIMIT` on every sweep) of a few statements, each bounded by the statement timeout (15 s), so seconds in practice.
- **Media registry purge**: after it took the lock it raises its statement timeout to 30 s for the bounded DELETE (`MEDIA_REGISTRY_PASS_STATEMENT_TIMEOUT_MS`), so one batch can hold the lock for up to about 30 s plus the guard read. A creator times out first (15 s) and retries.
- **Reporting export purge** (Issue #1938 restructured it to ONE transaction per batch): the transaction holds the lock while it removes artifact files, so the file loop stops taking new files after `EXPORT_RETENTION_FILE_BUDGET_MS` (10 s), well under the worker role's 30 s `idle_in_transaction_session_timeout` (`sql/190`); the lock is held for about that budget plus the two statements.
- **The checker's decide route** (`isStillDueForRetentionAnonymization`): the shared lock is taken at the re-check and held until the request transaction ends, i.e. through the whole erasure executor across the account class's tables. That is bounded only by the request role's `transaction_timeout` (120 s for `awcms_app`, `sql/190`), so a hold creation that arrives during an approval can see a 503 and has to retry; it never waits past its own 15 s. Approving an erasure is rare, human-driven work, which is why this was accepted rather than splitting the erasure.

Beyond that, PostgreSQL queues lock requests, so once a creator is waiting, new batches queue behind it instead of starving it. A batch that waits behind a creator is bounded by its own statement timeout and **fails closed** (nothing is deleted; the next scheduled run retries). Keep batches short: a new sweep that holds its transaction open for long (for example around a network call) lengthens this wait for every hold creation of the tenant, and external calls do not belong inside that transaction anyway. The one deliberate exception is local file removal in the export purge, which is why it has the time budget.

**Adding a sweep.** Check the hold and run the mutating statement in the **same** transaction, after the check. `tests/legal-hold-sweep-serialization.test.ts` pins the inventory of files that call the guard (adding one means adding it there, which is the review), that in every function that asks the guard and deletes or updates, both sit in ONE transaction callback (a check in one transaction and a mutation in another, or outside one, fails it), that the guard and `createLegalHold` take the lock before they read or write, and that a TypeScript caller of a legal-hold-aware destructive SQL function is a known wrapper that locks first. `sql/795` purge functions have no TypeScript caller yet; the day one is added it must take the shared lock too. `tests/integration/legal-hold-sweep-serialization.integration.test.ts` proves the behaviour with two real sessions, and carries a control that reproduces the original race with a lock-free guard.

**Not covered.** The database does not enforce a hold by itself: the `NOT EXISTS (...legal_holds...)` clauses in the `sql/940`, `sql/981` and `sql/881` functions read the committed state of their own statement and do not take this lock, so a caller that skips the lock (a hand-run `SELECT awcms_crm_lead_retention_sweep(...)`) is still exposed to the window. Enforcing the hold at the database level for every writer is recorded as a separate limitation.

### Manual purge endpoints honor a hold too (Issue #2107)

The scheduled sweeps are not the only irreversible delete paths. Four operator-triggered endpoints hard-delete a row: `POST /api/v1/blog/posts/{id}/purge`, `.../blog/pages/{id}/purge`, `.../blog/institutions/{id}/purge` and `.../media/objects/{id}/purge`. Each now goes through the same guard, in the **same transaction as the delete**, after the guard has taken the tenant's SHARED retention lock (`src/lib/retention/manual-purge-legal-hold.ts`, `refuseManualPurgeUnderLegalHold`). The order inside the route is: authorize, `Idempotency-Key`, replay lookup, **legal-hold guard**, eligibility checks, delete.

- **A held resource answers `409 LEGAL_HOLD_ACTIVE`** and nothing is deleted. The refusal writes one audit row at `warning` severity (`blog.post.purge_refused_legal_hold`, `blog.page.purge_refused_legal_hold`, `blog.institution.purge_refused_legal_hold`, `news_media.object.purge_refused_legal_hold`) carrying only the resource id, the descriptor key and the acting tenant user id: no title, slug, body or object key, and no hold id.
- **The refusal is not stored for idempotent replay.** A hold can be released, so a retry with the same `Idempotency-Key` re-evaluates instead of replaying a stale refusal.
- **Which descriptor each endpoint asks about.** Institutions: `blog_content.blog_institutions`. Posts: `blog_content.blog_posts`. Pages: `blog_content.blog_pages`. Media: `media_library.news_media_objects`. All are registered (posts and pages since Issue #2127), so a hold can be scoped to any of them or cover the whole tenant; a hold scoped to institutions does NOT protect posts or pages. The three blog descriptors are `delegated` with `status_transition_then_purge` and no scheduled sweep: registering them does not make the engine delete anything, because the only delete is the operator's manual purge of an already soft-deleted row. The constants are in `src/modules/blog-content/domain/blog-lifecycle-keys.ts`, and a test pins them to the registered keys.
- **Pending-upload TTL purge is outside hold scope.** `purgeExpiredPendingNewsMediaObject` (the `news-media-r2-reconcile` job) hard-deletes a `failed` upload past its TTL. Such a row never became a real resource (never published, referenced or retained), so a hold has nothing to protect there and honoring it would only leave a dead row and an orphan object store entry. The manual purge of a real, soft-deleted media object does ask the guard.
- **A hold committed concurrently is honored.** A purge that starts while a hold creator holds the EXCLUSIVE lock waits for the creator to commit, then reads the hold and is refused. A purge that holds the shared lock first finishes before the hold can be created, exactly as for a sweep batch.
- **Media: the bytes.** The endpoint only deletes the registry row (ADR-0056 section B) and calls no storage API, so a refusal leaves the row and the object untouched. `news-media:reconcile` passes the hold guard only to its registry-purge step; its R2 step has no hold check of its own, and is protected only indirectly: a held row still exists, so its object is not an orphan-in-R2.
- **A withdrawal by hand erases too** (Issue #2355). `POST /api/v1/website-engagement/submissions/{id}/withdraw` empties a form submission instead of deleting it. It asks the same guard for `website_engagement.submissions`, in the transaction that erases, and answers and audits the same way (`website_engagement.submission.withdraw_refused_legal_hold`).

The workflow-instance purge-eligibility function (`sql/759`) is a separate part of the same audit and is handled with its first caller, not here.

## Dry-run lifecycle planning

`GET /api/v1/data-lifecycle/registry` (descriptor list) →
`POST /api/v1/data-lifecycle/dry-run` (`{ descriptorKey,
retentionDaysOverride? }`) — pure `SELECT count(*)`, with no mutation at
all, without an `Idempotency-Key` (there is no side effect to make safe),
without persisting a row (unlike the scheduled job dry-run below, which DOES
record a run history snapshot for backlog visibility over time). Reports
`eligibleCount`/`heldCount`/`archivedCount`/`purgeableCount`/`blockedCount`.

## Scheduled job (`bun run data-lifecycle:archive-purge`)

`scripts/data-lifecycle-archive-purge.ts` — built on the shared worker
runner: advisory lock, timeout, SIGTERM/SIGINT-aware cancellation, JSON
telemetry. Iterates tenant-first; legal holds are re-fetched for each tenant
on each invocation (a new hold takes effect starting on the next pass, not
waiting for the next invocation).

- `"generic"` descriptors: archive batch (if `archive.archivable`) then purge
  batch, both limited to the rows that `purgeableRows` lets go and both bounded
  (`batchLimit` per pass, `maxPasses` safety bound). Only
  `deletion.mode === "hard_delete"` is executed.
- `"definer"` descriptors: the purge function, one batch per call, the same
  `maxPasses` bound; the count comes from the count function. A global one runs
  once per job run, after no tenant in particular, and is reported in the logs
  (`data_lifecycle.global_descriptor_pass`), not in the per-tenant run history.
- `"delegated"` descriptors (audit/finance/payroll/integration): a dry-run
  snapshot only, NEVER a mutation — the real purge still goes through each
  existing job (or one that will be built alongside its owning module).
- Payroll tables are the exception: the worker may not read or count them, so the
  job takes no snapshot and its result lists them as not counted
  (`PAYROLL_NOT_COUNTED_DELEGATED_TABLES`, Issue #957). The gate
  `data-lifecycle:worker-grants:check` refuses an entry that is not a payroll table,
  names no issue, or is no longer needed.
- `--dry-run`: no mutation for either mode, the snapshot is still recorded.

`bun run data-lifecycle:archive-purge --dry-run --json-output=<path>` is safe
to run in production as a preview before scheduling it for real.

### Cursor boundary precision (microsecond vs millisecond)

PostgreSQL `timestamptz` has microsecond precision; JavaScript `Date` only
milliseconds. Every cursor boundary comparison (`archivedThrough` for purge,
`resumeAfter` for resuming an archive) needs padding with
`CURSOR_BOUNDARY_SAFETY_MARGIN_MS` (1ms) — without it, the boundary row
itself fails the `<=`/`>` comparison against its own precision-truncated
value (proven empirically on the `awcms-mini` base through a large-volume
test — see the module's technical documentation for the full detail once it
is ported). The impact if not handled: purge loses exactly one row per cycle
(the boundary row is never deleted), and archive resume re-archives the last
row endlessly up to the `DEFAULT_MAX_PASSES` bound.

### Rows that earlier releases deleted too early (Issue #2434)

Before the release with `sql/1210`, the job chose rows of the `"generic"` tables by
age alone. Where it was scheduled, it may have deleted rows that still counted. The
repository cannot tell whether that happened in a given deployment. A row is only
affected if it was older than the period in the table, so a deployment that has had
the table for a shorter time than that has normally lost nothing from it.

| Descriptor                                | Rows deleted too early                                                     | After                          | Since     |
| ----------------------------------------- | -------------------------------------------------------------------------- | ------------------------------ | --------- |
| `newsletter.subscribers`                  | confirmed, unsubscribed and suppressed; people who had just asked again    | 30 days from the first sign-up | `v10.0.0` |
| `identity_access.password_reset_tokens`   | links still valid, only where their lifetime is set to more than 7 days    | 7 days from creation           | `v7.0.0`  |
| `identity_access.invitations`             | invitations sent again and still valid                                     | 90 days from the first one     | `v8.0.0`  |
| `data_lifecycle.subject_requests`         | requests for export or erasure still waiting for approval (archived first) | 2555 days from creation        | `v9.0.0`  |
| `omes_control.enrollments`                | enrolled workers and challenges still valid                                | 30 days from creation          | `v10.4.0` |
| `omes_control.operation_requests`, `jobs` | open requests and jobs                                                     | 60 days from creation          | `v10.4.0` |
| `omes_control.worker_results`             | results, deleted together with their job                                   | 60 days instead of 730         | `v10.4.0` |
| `omes_control.deployments`                | the present state of a server that is in use                               | 180 days from the last change  | `v10.4.0` |
| `omes_control.servers`                    | servers in use                                                             | 365 days from creation         | `v10.4.0` |
| `omes_control.repository_progress_config` | the repository setting                                                     | 365 days from creation         | `v10.4.0` |
| `omes_control.ai_egress_approvals`        | approvals nobody has decided yet                                           | 730 days from creation         | `v10.4.0` |
| `omes_control.ai_privacy_posture`         | the present posture of a server that is in use                             | 730 days from the last report  | `v10.4.0` |

**Stop the old job before you apply `sql/1210`.** Take out the crontab line that
contains `data-lifecycle:archive-purge` (it is in `deploy/cron/awcms.crontab` and
`ops/awcms-jobs.crontab`), or stop the systemd timer or platform task that you set
up for that command, and let a running one finish. Put it back when the new release
runs. The database refuses the wrong deletes of an old job only for newsletter
subscribers, support access grants, OMES servers, OMES enrollments, OMES jobs (and
with them their results) and the repository setting. From the other tables above it still deletes by age.

**What was deleted can be counted.** Every purge wrote an audit event. Run this per
tenant, with the tenant set (`app.current_tenant_id`), and read it together with the
descriptor key:

```sql
SELECT resource_type, count(*) AS runs,
       sum((attributes->>'purgedCount')::int) AS deleted_rows,
       min(created_at) AS first_run, max(created_at) AS last_run
FROM awcms_audit_events
WHERE module_key = 'data_lifecycle' AND action = 'purge'
GROUP BY resource_type ORDER BY resource_type;
```

The event holds the number of rows, not which rows. For `newsletter.subscribers`
the number also contains requests nobody confirmed, which were meant to go. Audit
events have a retention period of their own, so older runs may be missing.

**Restoring is only possible from a backup, and it is the operator's decision.**
Points to weigh: somebody may have unsubscribed or asked for erasure after the
backup was made, and an address that lost its `suppressed` or `unsubscribed` row
could have signed up again since. A worker whose enrollment was deleted has to be
enrolled again. The purge has no evidence that a server without a server record was
decommissioned, so it keeps the enrolled workers, deployments and AI privacy posture
that name such a server; remove them by hand if the server is really gone.

### Rows that stay without an end (Issue #2434)

- **Suppressed newsletter addresses.** A suppression has no period: it is what
  refuses the address. An operator can remove the address itself (next section).
- **Support access grants.** A grant stays while an audit event or an access
  decision names it. The job of this page removes old access decisions, but only
  `bun run logs:audit:purge` removes audit events. Where that job is not scheduled,
  a grant that an audit event names stays without end.

### Newsletter addresses: periods and removal (Issue #2449)

| Status         | How long the address stays                                                                |
| -------------- | ----------------------------------------------------------------------------------------- |
| `pending`      | 30 days after the last confirmation mail (a deployment may set 7 to 365)                  |
| `active`       | while the subscription lasts                                                              |
| `unsubscribed` | one year after the day the person left; fixed, in the descriptor and in `sql/1230`        |
| `suppressed`   | without end, or until an operator removes it; then only a keyed hash of the address stays |

`bun run data-lifecycle:archive-purge` applies the first and the third row, so
nothing goes where that job is not scheduled. Using the unsubscribe link again does
not start the year again. The year is the longest period, not a promised one: when
somebody enters the address in the public form again, it becomes `pending`, and it goes
after 30 days if nobody confirms it. The privacy notice of the controller names these periods;
no notice is sent before or after.

**Removal.** `/admin/newsletter` and `DELETE /api/v1/newsletter/subscribers/{id}`
remove one address at the person's request. It needs `newsletter.subscribers.delete`
and is refused under a legal hold on `newsletter.subscribers` or the tenant. What
stays elsewhere:

- **Mail queue.** A confirmation mail that still waits is cancelled. A cancelled or
  sent one keeps the address for the retention period of the mail queue.
- **Audit trail.** Older entries hold the masked address, and the reason somebody
  wrote for a suppression, for their own period. The entry of the removal holds
  neither.
- **Backups.** A restore brings the address back, and this removal is not repeated.
  Until it is, note the removals made since the backup and repeat them by hand.
- **The hash of a suppressed address** is still personal data: whoever has the key can
  test a known address against it. It can only be compared with a key of
  `EMAIL_RECIPIENT_HASH_KEYS`. Keep that key in the ring as long as
  `bun run security:readiness` counts rows on it. If the key is lost, the hash
  matches nothing: the removed address can be entered again and gets a confirmation
  mail. Nothing can rebuild it, because the address is gone.

## Archive port and restore procedure (local/offline archive)

Provider-neutral (`domain/archive-port.ts`); the default AND first target
adapter: `local_offline` (`infrastructure/local-archive-adapter.ts`) —
writes JSONL/CSV artifacts to `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH`, SHA-256
checksum, manifest recorded in
`awcms_data_lifecycle_archive_manifests` (location, row count, cursor range,
checksum, schema version, restore procedure reference).
`external_object_storage` is a valid value for `archive.port`
(forward-compatible typing) but there is no real adapter yet.

**Restore procedure (local/offline archive):**

1. Find the manifest via `GET /api/v1/data-lifecycle/runs` (correlate on
   `jobRunId`/`correlationId`) or query
   `awcms_data_lifecycle_archive_manifests` directly (admin/operator access).
2. Verify integrity BEFORE using any artifact:
   `ArchivePort.verify(artifactLocation, checksumHex)` — recompute SHA-256
   and compare; it must be `true` before continuing.
3. Read the artifact contents: `ArchivePort.read(artifactLocation)` — returns
   rows as `Record<string, unknown>[]`. **The returned values are JSON/CSV-
   native** (string/number/boolean/null/object), NOT automatically cast back
   to their original Postgres column types (e.g. a `timestamptz` column comes
   back as an ISO string, not a `Date` object) — the restoring operator MUST
   re-cast per column according to the target schema, never assume it is
   already correct. For financial data (e.g. `numeric` columns for monetary
   values), a wrong cast is a more serious data integrity risk than on CMS
   data — validate type and precision explicitly.
4. Restore-INTO-the-source-table is a **separate manual operator procedure**
   that is documented — this port deliberately does NOT write back into the
   source table automatically (the same "no shared-table write" constraint
   applies: only the code of the module that OWNS the table may write to its
   table). Restore means an operator (with direct DB admin access, outside
   the API) runs a manual `INSERT` of the already-read rows into the target
   table, validating `tenant_id`/constraints before inserting.
5. Reconciliation: compare the manifest's `rowCount` against the number of
   rows returned by `read()` — they must match exactly; a mismatch means the
   artifact is corrupt or the location is wrong, STOP the restore and
   investigate before continuing.

The end-to-end testing target (checksum + read + row count reconciliation)
follows the `awcms-mini` base integration test pattern once this module is
implemented in AWCMS.

## Partitioning policy and runbook guidance

`partition.eligible`/`partition.granularity` on a descriptor are
**guidance**, not automation — partitioning operations are only automated
once PostgreSQL safety can be proven, and a destructive migration of an
entire existing table in one PR remains out of scope. High-volume
descriptors (e.g. `logging.audit_events` monthly; high-volume
finance/inventory transaction tables once their modules exist) are future
candidates; low-volume descriptors (form drafts, run history) mark
`eligible: false` (the volume does not yet justify the complexity of
partitioning).

**Runbook (if it is ever implemented — an evaluation checklist, not proven
execution steps):**

1. Prove that real volume justifies partitioning (row count/growth rate
   metrics, not assumptions) — see §Metrics below.
2. A PostgreSQL partitioning migration MUST be non-destructive: create a new
   partitioned table, copy the data in batches (not a direct `ALTER TABLE` on
   a large live table), swap names in a short transaction, verify the row
   counts match exactly before dropping the old table.
3. RLS policies and indexes must be recreated EXACTLY the same on every child
   partition — doing it on the parent table alone is not enough (PostgreSQL
   declarative partitioning inherits RLS from the parent only for some
   operations; test explicitly before claiming it is safe).
4. Application role grants (`awcms_worker`/`awcms_app`) must be re-verified
   as applying to the new partitions (a grant on a partitioned parent table
   does not always automatically inherit to every child created later,
   depending on the `ALTER DEFAULT PRIVILEGES` strategy).
5. Run a real load test (`EXPLAIN ANALYZE` query plans on representative
   queries) BEFORE and AFTER partitioning — a partitioning scheme with the
   wrong granularity can slow things down, not speed them up.
6. An explicit rollback plan before the production cutover.

## Config and readiness checks

One new var (target): `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` (default
`./var/data-lifecycle-archive`; the append-only histories above need it set). `security:readiness` adds two checks
(`checkDataLifecycleRegistryValid` — critical, revalidates the entire
registry; `checkDataLifecycleLegalHoldReleaseSeparate` — critical, verifies
that `legal_hold.create`/`.release` remain separate permissions and that
`release` remains classified high-risk).

## Metrics

Follows the `src/lib/observability/metrics-port.ts` pattern — low-cardinality
labels, never a tenant id or row content:
`job_run_total`/`job_run_duration_ms`/`job_run_item_count` (generic, from the
shared worker runner, automatically applying to
`data-lifecycle:archive-purge` with no extra instrumentation).
Volume/backlog/held-data per descriptor is available through `GET /api/v1/
data-lifecycle/runs` (run history, aggregated counts) and
`GET /api/v1/data-lifecycle/registry` (registered descriptors) — not an extra
dedicated Prometheus metric (the run history aggregate already answers "how
big is the backlog" without duplicating the metrics-port mechanism for the
same data).

## Compliance mapping

The principle that applies to EVERY row of the tables below: **retention is a
per-data-class decision declared by the table's owner** (see §Data
retention), not one universal legal number claimed to be correct for every
jurisdiction/data type. This module provides the MECHANISM (registry,
dry-run, legal hold, archive, safe purge) — the organisation using AWCMS is
still obliged to adopt its retention policy, within the legal minimum of the note above, —
this is an additional responsibility compared with a generic CMS base, not
something that becomes automatically correct once the code is ported.

### UU PDP (Personal Data Protection Law, Law No. 27/2022)

| UU PDP principle                                        | Implementation (target)                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Storage limitation (data kept no longer than necessary) | Every descriptor declares explicit `retentionMinDays`/`retentionMaxDays`/`defaultRetentionDays`; the dry-run exposes the "eligible" backlog before a real purge is run                                                                                                                                       |
| Right to erasure / data subject requests                | Bounded purge + audit exist as a MECHANISM; the decision of WHEN to delete on a subject's request remains an operational decision by the operator, not automatic from this module — for payroll/HR data that decision must also weigh employment retention obligations that may override the erasure request |
| Processing accountability                               | Every purge (`"generic"` mode) is audited as `critical` with `descriptorKey`/`purgedCount`/`cutoffIso`; the run history holds aggregated execution evidence                                                                                                                                                  |
| Legal hold vs the right to erasure                      | Legal hold OVERRIDES the routine right to erasure — compliance with another, legally valid obligation (e.g. a tax audit, an employment dispute) beats a routine erasure request, consistent with the usual UU PDP exemption for legal obligations                                                            |

### PP PSTE (Electronic Systems and Transactions Operation, Government Regulation No. 71/2019)

| Aspect                                                            | Implementation (target)                                                                                                                                                                              |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Obligation to retain electronic data for law enforcement purposes | The explicit legal hold mechanism lets an operator preserve data beyond routine retention when a competent authority requests it, with `authorityReference` as evidence of the request's legal basis |
| Electronic system reliability                                     | Bounded batches (never an unbounded DELETE), advisory lock (never a concurrent double purge), archive checksums (verified integrity)                                                                 |

### ISO/IEC 27001:2022 Annex A (code-relevant controls)

| Control                              | Implementation (target)                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| A.5.33 Protection of records         | Archive manifest + checksum + restore procedure before the physical purge (for archivable descriptors)                                             |
| A.5.34 Privacy and protection of PII | Dry-run/run history aggregate counts, never row content/individual PII                                                                             |
| A.8.10 Information deletion          | Bounded, audited, permission-gated purge; explicit `deletion.mode` per table                                                                       |
| A.5.15 Access control                | ABAC default-deny + RLS on every endpoint; separate create/release legal hold permissions                                                          |
| A.8.15 Logging                       | Every purge (`"generic"`) and every legal hold action is audited `critical`/`warning` via the existing `recordAuditEvent` (no new audit mechanism) |

### ISO/IEC 27002:2022 (implementation guidance for the controls above)

Class-based retention guidance (not one global number) aligns with 27002
§5.33 ("retention periods should take into account... legal, statutory,
regulatory and contractual requirements" — plural, per data type). Secure
deletion guidance (27002 §8.10) is reflected in the explicit per-descriptor
`deletion.mode` (`hard_delete`/`anonymize`/`status_transition_then_purge`)
instead of one uniform strategy.

### ISO/IEC 27005:2023 (risk management)

| Risk                                                            | Mitigation (target)                                                                                                                                                                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An unbounded purge locking an old table                         | A mandatory `batchLimit` per descriptor (validated by the registry gate, absolute maximum 50,000), bounded statements, never a `DELETE` without a `LIMIT`                                                             |
| Legal hold silently bypassed                                    | Precedence is checked unconditionally before any purge branch; `legalHold.applicable` is not a technical gate (see §Legal hold)                                                                                       |
| Accidental cross-tenant purge                                   | RLS FORCE + an explicit `tenant_id` filter in every query; the job iterates tenants ONE BY ONE via separate tenant-scoped transactions, never one cross-tenant query                                                  |
| A corrupt/unrecoverable archive artifact                        | A mandatory SHA-256 checksum per manifest, `verify()` before use, tested end-to-end                                                                                                                                   |
| Credentials leaking through logs/archives                       | `artifactLocation` is always a path/URI, never a credential; no new mechanism writes a raw secret to a log                                                                                                            |
| An early purge of finance/payroll data breaking legal retention | `finance.*`/`hr_payroll.*` descriptors need a `retentionMinDays` of at least 4,018 (see the note at the start of this document); the registry refuses less (#1447) — a risk with no counterpart in a generic CMS base |

### ISO/IEC 27701:2025 (privacy extension to ISO 27001, PIMS)

The dry-run and the run history aggregate (a count per descriptor per
tenant), never exposing individual row identifiers/values — aligned with the
PIMS data minimisation principle. The legal hold's `authorityMetadata`
(jsonb) is documented as non-secret but is still tenant-scoped under RLS —
never cross-tenant even when it holds external authority metadata.

### ISO/IEC 22301 (business continuity)

Archive-before-purge (for archivable descriptors) is evidence of retention
that can be recovered after an incident — a manifest + checksum + a restore
procedure that is documented and tested (not merely claimed) is part of
historical data recovery readiness. See also
[`resilience-dr-verification.md`](resilience-dr-verification.md) for full
database backup/restore coverage (independent of this module's archive
mechanism — the archive manifest complements, and does not replace, routine
database backups).

## Limitations recorded, not ignored

- **This module does not exist at all in AWCMS yet** — the main gap at the
  current foundation stage, separate from the technical limitations below
  that apply once the port from the base is complete.
- **The ERP descriptors above are merely illustrative examples** — there is
  no real finance/inventory/HR-payroll/integration module to register yet;
  the actual list will be determined when those modules are built.
- **`scope: "global"` descriptors** are executed only as `"definer"`
  descriptors. A global descriptor of another mode is accepted by the registry
  validator and skipped, not wrongly executed.
- **No dedicated admin UI screen** is planned as part of the initial
  acceptance criteria — API first, an `/admin/data-lifecycle` screen is a
  sensible follow-up.
- **External object-storage adapter** — `local_offline` only in the initial
  target implementation.
- **Cursor tie edge case** — see §Cursor boundary precision above; the
1ms bound that may remain after the fix (based on the base's experience) is
not theoretically eliminated entirely.
</content>
