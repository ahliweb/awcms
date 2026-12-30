🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](legacy-ledger-pii-inventory.id.md)

# PII inventory and retention proposal for the legacy ledger tables

> **This is a proposal, not a legal-compliance claim.** Nothing here changes the ledger, a descriptor, the gate, a migration, any code, or any data. The periods below are proposals with a written basis; the owner approves retention per module group in a later step (the group table in section 6 is the approval unit). Where a period needs a business or legal call it says `needs owner decision` and lists the options instead of guessing.

Issue: [#1501](https://github.com/ahliweb/awcms/issues/1501), sub-issue (1) of epic [#1397](https://github.com/ahliweb/awcms/issues/1397). Owner decision K19.16 (24 Nov 2026) made it ready. Rules it builds on: [`data-lifecycle.md`](data-lifecycle.md) section "Legacy tables without a descriptor: review order".

## 1. Recount (reproducible)

The number of tables is read from the ledger in code, never counted by hand.

| Item                                        | Value                                                                                                                                                 |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recount date                                | 2026-12-31                                                                                                                                            |
| Base commit (origin/main)                   | `04312715` + Issue #1397                                                                                                                              |
| Ledger tables (`TABLES_PREDATING_THE_RULE`) | **41**                                                                                                                                                |
| Gate output                                 | `bun run data-lifecycle:table-coverage:check` prints `41 utang warisan (hanya boleh menyusut)` on the same commit (the gate message is in Indonesian) |

```sh
bun scripts/data-lifecycle-ledger-inventory.ts --count    # prints the number of ledger tables
bun scripts/data-lifecycle-ledger-inventory.ts --tables   # one table name per line
bun scripts/data-lifecycle-ledger-inventory.ts               # columns, sql/ source lines, subject-data classification
bun test tests/data-lifecycle-ledger-inventory.test.ts
```

The script (`scripts/data-lifecycle-ledger-inventory.ts`) folds `sql/` in filename order (CREATE TABLE, then ADD, DROP and RENAME COLUMN) and reads the existing `subjectData` descriptors and `NO_SUBJECT_DATA` refusals. The test proves that its count equals the length of the ledger and that every table in section 5 of this document appears exactly once, so a ledger that shrinks or grows turns the test red until this document is updated.

## 2. Conventions

- **PII verdict.** `yes`: a column holds personal data itself (name, login identifier, contact detail, IP address or a hash of one, an IdP subject), or the row records something ABOUT a person identified by an id (an access grant, an assignment, a delegation). `no`: no such column; at most actor stamps (`created_by`, `deleted_by`, `requested_by`), which resolve to nobody once the identity is anonymised (the `severed_with_subject_row` answer in the subject-data registry). `unknown`: a free-form `jsonb` or text column whose content depends on what callers write; listed separately in section 5 with the question that decides it.
- **Tier.** T1 direct personal data or network identifiers; T2 row about a person by id; U unknown; T3 actor stamps only; T4 no person column.
- **Volume.** H grows with requests, sign-ins or events; M grows with users, content or admin actions; L bounded by tenants or authored configuration. These are judgements from how the code writes the table, not measurements; no database was read.
- **Rank.** PII verdict first (T1, T2, unknown, then no/T3, no/T4), then sensitivity, then volume, then name.
- **Disposition.** `descriptor`: an age-based retention descriptor; `bounded`: a `BOUNDED_BY_DESIGN` candidate (the table does not grow with traffic); `owner`: needs the owner's decision before either.
- Free-text `reason` and `note` fields written by authorised staff about an action (workflow, access, tenant status, moderation) can name a person. They were NOT classified one by one as unknown, because that would mark most of the schema; the owner may reclassify them.
- Secrets (password hashes, token hashes, client secrets) are listed only where they sit beside personal data; protecting a secret is a confidentiality question, not a retention one.

## 3. Summary

| Measure                                     | Tables |
| ------------------------------------------- | -----: |
| Ledger tables                               |     41 |
| PII `yes` (T1: 0, T2: 2)                    |      2 |
| PII `unknown`                               |      1 |
| PII `no` (T3 actor stamps: 28, T4 none: 10) |     38 |
| Disposition `descriptor`                    |     21 |
| Disposition `bounded`                       |     10 |
| Disposition `owner`                         |     10 |

## 4. Retention bases

Each proposed period cites a basis code. The periods are proposals; the figures quoted come from code or documents of this repository, with the file and line.

_Columns:_ Code — Basis

- **AUD:** Access-control and authorisation history. Aligned with the audit-event default of 730 days (`AUDIT_EVENT_DEFAULT_RETENTION_DAYS`, `src/modules/logging/application/audit-purge.ts:54`) and inside the 365-1825 day audit_security band in `data-lifecycle.md`. Option for the owner: 1825 days.
- **CAT:** Catalogue or reference data synced from code or a public dataset. Rebuilt on the next sync or import, holds no traffic, so there is nothing to age out.
- **CFG:** Configuration authored by an administrator, one row per tenant or per authored item, never accumulated by traffic. It lives as long as the tenant. Candidate for a `BOUNDED_BY_DESIGN` entry (the existing entries use exactly this argument).
- **CMT:** Comments. The existing job `comments:retention` already anonymises comment authors after 365 days (`COMMENTS_DEFAULT_ANONYMIZE_DAYS`, `scripts/comments-retention.ts:33`) and keeps the append-only moderation history by design (same file, lines 5-10). Reports of abuse were proposed at the same 365 days, but the owner decided otherwise on 2026-12-09 (Issue #1690): `awcms_comments_reports` follows the telemetry class, so `reporter_ip_hash` is anonymised after 90 days and the row is deleted 13 months after the report is resolved. The owner also decided (2026-12-09, Issue #1933) that the free text `detail` is emptied at the same 90 days, and (2026-12-10) that the 90 days count from the day the report is created, in any status. The policy IS enforced since Issue #1933 (`sql/985`): the table has left this ledger and has the delegated descriptor `comments.reports`. IP hash and detail are cleared 90 days after the report is created, any status; the row is deleted 13 months after it is resolved; open reports are never deleted. `resolved_at` is the deletion clock (stamped by a trigger when a report becomes reviewed or dismissed, kept consistent by a CHECK; rows already resolved start counting at the migration), `comments:retention` anonymises (hash replaced by `anonymized:<uuid>`, `detail` emptied) and deletes accordingly, and the database binds `awcms_worker` to the same windows.
- **CNT:** Authored content. Live rows are the product and are not aged out. Soft-deleted rows exist to allow restore; 180 days is proposed as the restore window (options: 90 or 365). No statute known to this document requires keeping deleted CMS drafts; this is a product call the owner may change.
- **DER:** Derived and rebuildable (projections, search index). The source of truth is elsewhere; rows are removed with the source row, and bounded per projection or stream.
- **ENT:** Entity table of a person or tenant. Its lifecycle is the account's lifecycle, not an age: it is anonymised or removed through the subject-data erasure path (ADR-0094), not by an age-based purge. How long an INACTIVE account may be kept is a business and legal call, so it is marked needs owner decision with options 2 years, 5 years, or until the person requests erasure.
- **EVT:** Event log. The floor is the longest of: the delivery retention (120 days, `DELIVERY_DEFAULT_RETENTION_DAYS`, `src/modules/domain-event-runtime/application/delivery-retention-purge.ts:46`) and, once `SYNC_REPLICABLE_EVENT_TYPES` is non-empty, the longest time an offline node may stay away (`/sync/pull` reads this table, ADR-0077). Because `payload` may carry personal data the proposal is the short end: 180 days. Needs owner decision between 120, 180 and 365.
- **HLD:** Compliance bookkeeping of the lifecycle engine itself. A hold record is evidence that a retention rule was suspended; deleting it by age could erase that evidence, so the period is an owner decision.
- **OPS:** Operational run history and telemetry. 90 to 180 days, the same band the repo already uses for comparable tables (webhook delivery 90, deliveries 120, `data_lifecycle_runs` 180 in `data-lifecycle.md`).
- **REV:** Revision history of content. It grows with every save, so it is the highest-volume content table; the cap (by count or by age) is a product call. Needs owner decision, options: keep the last 50, or 730 days.
- **SEC:** Single-use security artifact with a lifetime of minutes and no evidentiary role: the audit trail records the sign-in, not the artifact. Proposed 7 days after expiry or consumption; 7 is the lowest floor the repo's descriptors use (`retentionMinDays: 7`).
- **SES:** Credential or session records. 90 days after expiry or revocation, enough to investigate an account takeover that is reported late, while the audit trail (730 days) keeps the sign-in evidence. Options: 30 or 180 days.
- **SUP:** Suppression list. Deleting an entry re-enables sending to an address that opted out or complained, so removal is not age-based for those reasons. Hard bounces can age out (365 days) because mail providers re-evaluate addresses. The opt-out rule is a legal call, hence needs owner decision.
- **SYN:** Offline sync. Retention must outlast the longest time an offline node can be away and the time needed to resolve a conflict; both are operating decisions (ADR-0077, `docs/awcms/08_offline_online_sync_design.md`). 90 days for processed batches and inbox, 365 days for resolved conflicts.
- **VIS:** Visitor analytics. These are the defaults of the job that already exists, `analytics:purge` (`src/modules/visitor-analytics/domain/visitor-analytics-settings.ts:69-71`): raw IP and login snapshot 30 days, rollups 730 days. Session rows (`awcms_visitor_sessions`) have since left this ledger: Issue #1686 gave them their own descriptor and enforcement (`sql/610`), so they are anonymised in place after 90 days of inactivity and deleted after 13 months (395 days), no longer "session rows 90 days". Proposing the remaining defaults as the descriptor makes the existing behaviour visible, not new.
- **WF:** Workflow records. A workflow approves business actions, possibly financial ones, whose own retention can be years (the KUP-related note in `data-lifecycle.md`). The period therefore follows the governed resource and is an owner decision. Options: 1825 days after completion, 3650 days after completion, or follow the governed resource.

## 5. Ranked inventory (every ledger table once)

Source notation `[NNN:line]` means `sql/NNN_*.sql` at that line, the statement that declared the column. For tables with no personal-data column the bracket is the CREATE TABLE line.

| Rank | Table                                    | Module group         | PII     | Tier | Vol | Personal-data columns (sql/NNN:line)                                                                                        | Subject-data today | Proposed retention                                  | Basis | Disposition |
| ---: | ---------------------------------------- | -------------------- | ------- | ---- | --- | --------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------- | ----- | ----------- |
|    1 | `awcms_workflow_task_assignments`        | workflow             | yes     | T2   | M   | tenant_user_id [013:203]; reassigned_to_tenant_user_id [013:207]                                                            | severed            | needs owner decision                                | WF    | owner       |
|    2 | `awcms_workflow_delegations`             | workflow             | yes     | T2   | L   | delegator_tenant_user_id [013:307]; delegate_tenant_user_id [013:308]; reason [013:313]                                     | severed            | needs owner decision                                | WF    | owner       |
|    3 | `awcms_workflow_instances`               | workflow             | unknown | U    | M   | facts [013:111]                                                                                                             | severed            | needs owner decision                                | WF    | owner       |
|    4 | `awcms_blog_revisions`                   | blog_content         | no      | T3   | H   | stamps: created_by_tenant_user_id [035:271]                                                                                 | severed            | follows the parent; age cap needs owner decision    | REV   | owner       |
|    5 | `awcms_business_scope_assignment_events` | identity_access      | no      | T3   | M   | stamps: actor_tenant_user_id [027:167]                                                                                      | severed            | 730 d after the event                               | AUD   | descriptor  |
|    6 | `awcms_comments_moderation_events`       | comments             | no      | T3   | M   | stamps: actor_user_id [066:169]                                                                                             | severed            | retained with its comment; no independent age purge | CMT   | bounded     |
|    7 | `awcms_workflow_decisions`               | workflow             | no      | T3   | M   | stamps: decided_by_tenant_user_id, on_behalf_of_tenant_user_id [013:272]                                                    | severed            | needs owner decision                                | WF    | owner       |
|    8 | `awcms_blog_ads`                         | blog_content         | no      | T3   | M   | stamps: deleted_by [037:142]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|    9 | `awcms_blog_redirects`                   | blog_content         | no      | T3   | M   | stamps: deleted_by [035:306]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   10 | `awcms_blog_terms`                       | blog_content         | no      | T3   | M   | stamps: deleted_by [035:206]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   11 | `awcms_reporting_reconciliation_runs`    | reporting            | no      | T3   | M   | stamps: requested_by [015:146]                                                                                              | severed            | 180 d                                               | OPS   | descriptor  |
|   12 | `awcms_seo_redirects`                    | seo_distribution     | no      | T3   | M   | stamps: created_by, updated_by, deleted_by [060:49]                                                                         | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   13 | `awcms_site_search_index_runs`           | site_search          | no      | T3   | M   | stamps: triggered_by [064:166]                                                                                              | severed            | 90 d                                                | OPS   | descriptor  |
|   14 | `awcms_theming_config_versions`          | theming              | no      | T3   | M   | stamps: created_by [033:48]                                                                                                 | severed            | no age purge; version cap needs owner decision      | CNT   | owner       |
|   15 | `awcms_theming_preview_sessions`         | theming              | no      | T3   | M   | stamps: created_by [033:182]                                                                                                | hard_delete        | 7 d after expiry                                    | SEC   | descriptor  |
|   16 | `awcms_auth_providers`                   | identity_access      | no      | T3   | L   | stamps: created_by, updated_by, deleted_by [025:52]                                                                         | severed            | no age purge; follows the tenant                    | CFG   | bounded     |
|   17 | `awcms_blog_menus`                       | blog_content         | no      | T3   | L   | stamps: deleted_by [037:52]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   18 | `awcms_blog_templates`                   | blog_content         | no      | T3   | L   | stamps: deleted_by [037:26]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   19 | `awcms_blog_widgets`                     | blog_content         | no      | T3   | L   | stamps: deleted_by [037:110]                                                                                                | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   20 | `awcms_data_lifecycle_archive_manifests` | data_lifecycle       | no      | T3   | L   | stamps: created_by [055:119]                                                                                                | severed            | kept while the archive artifact it describes exists | HLD   | owner       |
|   21 | `awcms_domain_event_replays`             | domain_event_runtime | no      | T3   | L   | stamps: requested_by [009:269]                                                                                              | severed            | 180 d                                               | OPS   | descriptor  |
|   22 | `awcms_email_templates`                  | email                | no      | T3   | L   | stamps: created_by, updated_by, deleted_by, restored_by [014:43]                                                            | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   23 | `awcms_news_portal_ad_placements`        | blog_content         | no      | T3   | L   | stamps: deleted_by [045:19]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   24 | `awcms_news_portal_homepage_sections`    | blog_content         | no      | T3   | L   | stamps: deleted_by [044:14]                                                                                                 | severed            | live: no age purge; soft-deleted: 180 d             | CNT   | descriptor  |
|   25 | `awcms_offices`                          | tenant_admin         | no      | T3   | L   | stamps: created_by, updated_by, deleted_by, restored_by [002:20]                                                            | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   26 | `awcms_reporting_rebuild_runs`           | reporting            | no      | T3   | L   | stamps: requested_by [015:104]                                                                                              | severed            | 180 d                                               | OPS   | descriptor  |
|   27 | `awcms_reporting_scheduled_exports`      | reporting            | no      | T3   | L   | stamps: created_by, deleted_by [015:169]                                                                                    | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   28 | `awcms_roles`                            | identity_access      | no      | T3   | L   | stamps: deleted_by, restored_by [005:30]                                                                                    | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   29 | `awcms_tenant_domains`                   | tenant_domain        | no      | T3   | L   | stamps: created_by, updated_by, deleted_by [046:85]                                                                         | severed            | live: no age purge; soft-deleted: 180 d             | CFG   | bounded     |
|   30 | `awcms_tenant_status_transitions`        | tenant_admin         | no      | T3   | L   | stamps: actor_tenant_user_id [092:32]                                                                                       | severed            | retained while the tenant row exists                | ENT   | bounded     |
|   31 | `awcms_workflow_definitions`             | workflow             | no      | T3   | L   | stamps: created_by_tenant_user_id, published_by_tenant_user_id, retired_by_tenant_user_id, deleted_by, restored_by [013:39] | severed            | kept while any instance references the version      | WF    | owner       |
|   32 | `awcms_domain_event_consumer_effects`    | domain_event_runtime | no      | T4   | H   | none [009:228]                                                                                                              | retain             | 180 d after applied_at                              | OPS   | descriptor  |
|   33 | `awcms_sync_push_batches`                | sync_storage         | no      | T4   | H   | none [010:85]                                                                                                               | retain             | 90 d                                                | SYN   | descriptor  |
|   34 | `awcms_comments_threads`                 | comments             | no      | T4   | M   | none [066:38]                                                                                                               | retain             | follows the commentable resource                    | CMT   | bounded     |
|   35 | `awcms_module_health_checks`             | module_management    | no      | T4   | M   | none [008:149]                                                                                                              | retain             | 90 d                                                | OPS   | descriptor  |
|   36 | `awcms_sync_aggregate_versions`          | sync_storage         | no      | T4   | M   | none [011:5]                                                                                                                | retain             | no age purge; one row per synced aggregate          | SYN   | bounded     |
|   37 | `awcms_visitor_daily_rollups`            | visitor_analytics    | no      | T4   | M   | none [050:164]                                                                                                              | retain             | 730 d (existing job default)                        | VIS   | descriptor  |
|   38 | `awcms_workflow_join_arrivals`           | workflow             | no      | T4   | M   | none [013:241]                                                                                                              | retain             | follows the parent instance                         | WF    | owner       |
|   39 | `awcms_workflow_tasks`                   | workflow             | no      | T4   | M   | none [013:148]                                                                                                              | retain             | follows the parent instance                         | WF    | owner       |
|   40 | `awcms_domain_event_activity_daily`      | domain_event_runtime | no      | T4   | L   | none [009:300]                                                                                                              | retain             | 730 d                                               | OPS   | descriptor  |
|   41 | `awcms_sync_nodes`                       | sync_storage         | no      | T4   | L   | none [010:6]                                                                                                                | retain             | no age purge; one row per registered node           | CFG   | bounded     |

### Tables marked unknown

| Rank | Table                      | Question that decides it                                                                                                                                                               |
| ---: | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    3 | `awcms_workflow_instances` | Do `facts` hold personal fields of the person the workflow is about (name, salary) or only ids and amounts? Decided by the `facts_schema` of the definitions tenants actually publish. |

**Owner decision of 2026-12-06 (Issue #1698, epic #1397): `awcms_tenants` is HELD.** The owner accepted the retention policy table per data class and recorded two exceptions: the `awcms_tenants` row (policy proposed as tenant lifetime plus 5 years) waits for legal confirmation, and the `jsonb` columns classified `unknown` wait for sampling of real data. Until then this document does NOT decide either one: no descriptor, no `BOUNDED_BY_DESIGN` entry, no purge and no ledger removal for `awcms_tenants`; the row stays in the ledger and the question above stays open. Sub-issue #1698 lists only this table, so it stays open until the legal confirmation exists. The other four `tenant_admin` tables of section 6 (`awcms_offices`, `awcms_tenant_status_transitions`, `awcms_setup_state`, `awcms_tenant_settings`) are PII `no`, are not part of #1698 and are not changed here.

**Closed on 2026-12-27 (Issue #1698, ADR-0201 section 3):** the owner decided the period, 10 years after the end of the financial year in which the service ended. `awcms_tenants` now has a `dataLifecycle` descriptor and has left the ledger; the paragraph above is history. Replacing the names is not built.

### Answered on 2026-12-31 (no longer on the ledger)

Issue #1397: these 33 tables were proposed as `bounded` with no age purge, and the schema and the code that writes them, or the lack of such code, support that (`awcms_bff_clients` and `awcms_blog_ad_placements` have no live writer). Each has a reason in the `exemptions.boundedByDesign` of its module (`awcms_bff_clients`, which no module code writes, and `awcms_role_permissions`, which a module descriptor may not name because of `access:grant-readers:check`, are on the central `BOUNDED_BY_DESIGN` list). The reason says what bounds the table and what can still make it grow. This is not a compliance claim.

| Module               | Tables                                                                                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| identity_access      | `awcms_abac_policies`, `awcms_bff_clients`, `awcms_role_permissions`, `awcms_tenant_mfa_policies`                                                                                                     |
| comments             | `awcms_comments_settings`                                                                                                                                                                             |
| domain_event_runtime | `awcms_domain_event_consumer_state`                                                                                                                                                                   |
| idn_admin_regions    | `awcms_idn_region_datasets`, `awcms_idn_admin_regions`                                                                                                                                                |
| module_management    | `awcms_tenant_modules`, `awcms_module_settings`, `awcms_modules`, `awcms_module_dependencies`, `awcms_module_navigation`, `awcms_module_jobs`, `awcms_sidebar_menu_types`, `awcms_sidebar_menu_items` |
| seo_distribution     | `awcms_seo_tenant_settings`, `awcms_seo_redirect_settings`                                                                                                                                            |
| site_search          | `awcms_site_search_settings`                                                                                                                                                                          |
| theming              | `awcms_theming_tenant_state`                                                                                                                                                                          |
| blog_content         | `awcms_blog_ad_placements`, `awcms_blog_menu_items`, `awcms_blog_post_terms`, `awcms_blog_internal_tag_link_settings`, `awcms_blog_settings`, `awcms_blog_theme_settings`                             |
| data_lifecycle       | `awcms_data_lifecycle_cursors`                                                                                                                                                                        |
| media_library        | `awcms_media_library_tenant_state`                                                                                                                                                                    |
| reporting            | `awcms_reporting_projection_state`, `awcms_reporting_projection_cursors`, `awcms_reporting_projection_metrics`                                                                                        |
| tenant_admin         | `awcms_setup_state`, `awcms_tenant_settings`                                                                                                                                                          |

### Bounded proposals that stay on the ledger

| Table                                                                                       | Why it is not answered                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `awcms_auth_providers`                                                                      | Live providers are capped per tenant (`AUTH_SSO_MAX_PROVIDERS_PER_TENANT`, default 20), but removal is a soft delete: removed rows have no cap and keep `client_secret_ciphertext` indefinitely. |
| `awcms_comments_moderation_events`                                                          | History: one row per moderation act, author self-delete or retention anonymization, so visitors and a job add rows. Nothing deletes a row.                                                       |
| `awcms_comments_threads`                                                                    | A visitor's first comment creates the thread. It is unique per resource and locale, but it has no foreign key to the resource and no code deletes it, so it stays after the resource is purged.  |
| `awcms_sync_aggregate_versions`                                                             | One row per aggregate id a sync node pushes (`sql/011`): machines decide how many ids exist, and nothing deletes a row.                                                                          |
| `awcms_sync_nodes`                                                                          | A signed request with an unknown node code registers an inactive node (`resolveOrRegisterSyncNode`), so rows are not only administrator-registered nodes. Nothing deletes a row.                 |
| `awcms_tenant_status_transitions`                                                           | History: one row per status change of a tenant (`sql/092`), with no unique key over tenant and state and no deletion.                                                                            |
| `awcms_offices`, `awcms_reporting_scheduled_exports`, `awcms_roles`, `awcms_tenant_domains` | The proposal includes a 180-day period for soft-deleted rows, which needs approval and enforcement.                                                                                              |

The `awcms_workflow_*` tables also stay (Issue #1818).

## 6. Proposal per module group (approval unit)

The owner approves retention per module group. Ranks refer to the table in section 5. PII groups come first. The last columns map to the follow-up sub-issues of #1397 with a proposed size.

| Module group         | Tables | PII yes or unknown | Ranks                           | Sub-issue | Size | Approval                |
| -------------------- | -----: | -----------------: | ------------------------------- | --------- | ---- | ----------------------- |
| visitor_analytics    |      1 |                  0 | 37                              | (2)       | S    | awaiting owner approval |
| identity_access      |      3 |                  0 | 5, 16, 28                       | (2)       | M    | awaiting owner approval |
| email                |      1 |                  0 | 22                              | (2)       | S    | awaiting owner approval |
| comments             |      2 |                  0 | 6, 34                           | (2)       | S    | awaiting owner approval |
| workflow             |      7 |                  3 | 1, 2, 3, 7, 31, 38, 39          | (2)       | M    | awaiting owner approval |
| domain_event_runtime |      3 |                  0 | 21, 32, 40                      | (2)       | M    | awaiting owner approval |
| sync_storage         |      3 |                  0 | 33, 36, 41                      | (2)       | M    | awaiting owner approval |
| data_lifecycle       |      1 |                  0 | 20                              | (2)       | S    | awaiting owner approval |
| site_search          |      1 |                  0 | 13                              | (2)       | S    | awaiting owner approval |
| tenant_admin         |      2 |                  0 | 25, 30                          | (2)       | S    | awaiting owner approval |
| blog_content         |      9 |                  0 | 4, 8, 9, 10, 17, 18, 19, 23, 24 | (3)       | M    | awaiting owner approval |
| reporting            |      3 |                  0 | 11, 26, 27                      | (3)       | S    | awaiting owner approval |
| seo_distribution     |      1 |                  0 | 12                              | (3)       | S    | awaiting owner approval |
| theming              |      2 |                  0 | 14, 15                          | (3)       | S    | awaiting owner approval |
| module_management    |      1 |                  0 | 35                              | (3)       | S    | awaiting owner approval |
| tenant_domain        |      1 |                  0 | 29                              | (3)       | S    | awaiting owner approval |

Sub-issue (2) is one issue per module group that has a PII yes or unknown table; sub-issue (3) is one issue per remaining module. S is a small change set (a few descriptors and their README text); M adds either several decisions the owner must take first or a purge path that does not exist yet (sessions, challenges and event payloads have no age-based delete today; the recount greps found none).

## 7. What this document does not do

- It does not remove or add a ledger entry, and does not change the gate.
- It reads no production database; volumes are estimates from the code.
- It does not claim compliance with UU PDP or any other law. The periods are engineering proposals for the owner to confirm, ideally with legal advice for the rows marked `needs owner decision`.
