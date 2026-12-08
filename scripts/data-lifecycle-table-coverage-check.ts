#!/usr/bin/env bun
/**
 * `bun run data-lifecycle:table-coverage:check` — issue #437.
 *
 * Every `awcms_*` table must have ANSWERED the retention question. Not
 * answered it the same way — answered it at all.
 *
 * ## Why this is not the gate the issue asked for
 *
 * #437 asked for a gate over "high-volume tables" whose list is DERIVED rather
 * than hand-written, because a hand-written list is green forever for the
 * high-volume table nobody remembered to add. That reasoning still holds. What
 * does not hold is the premise that such a derivation exists here. Three were
 * built and measured against this schema before this one:
 *
 * 1. **Append-only in source** (a table the code only ever `INSERT`s into).
 *    46 tables, and wrong in both directions: `INSERT … ON CONFLICT DO UPDATE`
 *    reads as an append while being a bounded upsert, and the retention engine
 *    deletes through an interpolated `${tableName}` the scanner cannot see.
 * 2. **No deletion path** (never `DELETE`d, no cascading parent). 94 tables —
 *    because this schema uses `ON DELETE CASCADE` in exactly ONE migration, so
 *    "no cascade" describes almost everything and distinguishes nothing.
 * 3. **Unbounded by schema** (no UNIQUE constraint over entity columns). 121 of
 *    128. Real bounded tables key on curated text (`module_key`, `slug`,
 *    `tenant_code`), which is not a foreign key and cannot be told apart from a
 *    free-form value by looking at the DDL.
 *
 * A gate whose exemption list is 90% of the schema is the hand-written list
 * wearing a costume. So the question changed: instead of deriving WHICH tables
 * are high-volume — which requires knowing how the product is used — derive
 * only that a table EXISTS, and make the obligation impossible to skip.
 *
 * ## The shape, and why forgetting is impossible
 *
 * The table set comes from `sql/` via `deriveTableRlsStates` — the same
 * function `repo:inventory` uses, deliberately, so there is one answer to "what
 * tables are there" and not two that can drift.
 *
 * A table passes four ways, and a NEW table has only three of them:
 *
 * - a `dataLifecycle` descriptor — declared by the owning module, or (ADR-0076)
 *   in `INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS` when the table is owned by
 *   `src/lib/` and has no module to declare it. `data-lifecycle:registry:check`
 *   validates the contents of both and proves the second kind really is
 *   infrastructure-owned; this gate only asks whether one exists;
 * - SEALED AGAINST GROWTH — derived, not written down: no role holds INSERT on
 *   it anywhere in `sql/`, so its row count cannot grow at runtime. See
 *   `deriveSealedTables`. This is the one answer nobody has to remember to give,
 *   and the one a reviewer can check by running a query instead of by trusting
 *   a sentence;
 * - `BOUNDED_BY_DESIGN` — a reasoned refusal. **Starts empty.** A new bounded
 *   table joins it with a sentence a reviewer can disagree with;
 * - `TABLES_PREDATING_THE_RULE` — the tables that already existed. It may
 *   only SHRINK, and an entry that has since gained a descriptor is an error,
 *   not a tolerated duplicate.
 *
 * The derived pass arrived last and PAID for itself on the way in: it retired
 * three `BOUNDED_BY_DESIGN` entries whose prose argued exactly what it derives
 * (`awcms_entitlements`, `awcms_plans`, `awcms_plan_entitlements`) and five
 * ledger entries besides. A hand-written answer that the database already
 * enforces is not a second opinion — it is a copy that can go stale.
 *
 * The ledger carries no per-entry reason on purpose. One reason covers all of
 * them — they predate the rule — and inventing 114 individual justifications
 * would manufacture exactly the fiction this file exists to avoid. Its length
 * is a debt counter, printed on every run.
 *
 * What this cannot do is tell you that an EXISTING table on that ledger is
 * quietly eating the disk. It was never going to: that is a question about
 * traffic, and the honest place to answer it is `security:readiness` against a
 * real database, not a pure gate in the `check` chain.
 *
 * Pure: reads `sql/`, `listModules()`, and the infrastructure registry. No
 * database, no network.
 */

import { listModules } from "../src/modules";
import { INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS } from "../src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry";
import { fileExists, moduleOwnsTable } from "./lib/module-exemption-facts";
import { validateModuleExemptions } from "./lib/module-exemptions";
import { loadMigrations } from "./lib/migrations";
import { deriveTableRlsStates } from "./lib/table-rls-states";
import { deriveSealedTables } from "./sql-grants";

/**
 * A table whose row count is bounded by something other than time, declared
 * deliberately. **Empty, and meant to stay short.**
 *
 * An entry here says "this will not grow without bound, and here is why" — a
 * claim a reviewer can dispute. It is not a place to park a table because
 * writing the descriptor was inconvenient; a table that grows with traffic and
 * sits here is a lie that reads as a decision, which is worse than no entry.
 */
export const BOUNDED_BY_DESIGN: readonly {
  table: string;
  reason: string;
}[] = [
  // Issue #1693 (epic #1397): three REASONED REFUSALS "for now", unlike every
  // other entry here: the tables are NOT bounded and each reason says so. They
  // sit on the central list because `moduleOwnsTable` maps the module key
  // `workflow` to `src/modules/workflow/`, which does not exist (the directory
  // is `workflow-approval`), so the module cannot declare them itself. Owner
  // decision of 7 December 2026: record the 24-month policy, delete nothing,
  // decide the purge in Issue #1818 (ADR-0185). Remove these three entries when
  // that purge slice (S5) replaces them with a delegated descriptor.
  {
    table: "awcms_workflow_instances",
    reason:
      "Issue #1693, class 'Workflow' (owner decision 2026-12-06, refusal 'for now' recorded 2026-12-07). NOT bounded: one row per started approval, so growth follows business activity of every tenant with no ceiling. Policy decided by the owner: 24 months after the instance completes (ADR-0185 reads it as the default for a resource with no longer obligation; HR attendance corrections and procurement documents get a longer floor, 120 months). NOT automated: no code deletes an instance and the database refuses it for every role (sql/252, append-only invariant of Issue #999). The purge path (one terminal instance and its whole tree, per ADR-0185) is Issue #1818 and is built in slices; until its S5 the policy is a recorded decision, not a running clock. The jsonb column facts has PII status unknown and is HELD whole until sampling (owner decision), no column decision is taken here."
  },
  {
    table: "awcms_workflow_delegations",
    reason:
      "Issue #1693, class 'Workflow' (owner decision 2026-12-06, refusal 'for now' recorded 2026-12-07). NOT bounded: one row per delegation a delegator authors (createWorkflowDelegation), with no ceiling in time. The table has no instance, so 'after the instance completes' has no clock here; ADR-0185 section 8 proposes COALESCE(revoked_at, effective_to) + 24 months, only for a revoked or ended delegation and only while no surviving on-behalf-of decision matches its window. NOT automated: no code deletes a delegation and no clock runs; the delete path is Issue #1818 slice S4. The row names two people by tenant_user_id (delegator, delegate) and carries a free-text reason; a subject erasure severs the ids through the ADR-0094 descriptor and leaves the reason."
  },
  {
    table: "awcms_workflow_task_assignments",
    reason:
      "Issue #1693, class 'Workflow' (owner decision 2026-12-06, refusal 'for now' recorded 2026-12-07). NOT bounded: at least one row per task of every instance, so growth follows approvals with no ceiling. The row names the person asked to decide (tenant_user_id, and reassigned_to_tenant_user_id) and has no completion time of its own: it follows its task and its instance, so its retention is the instance's 24 months after completion (ADR-0185 section 1: the unit of purge is a whole terminal instance, never a slice of one table). NOT automated: no code deletes an assignment, and the database refuses a DELETE for every role except the table owner and superuser (sql/301); the purge, with the whole tree deleted in one transaction, is Issue #1818. Until then a subject erasure severs the ids (ADR-0094) and the rows stay."
  },
  {
    table: "awcms_abac_policy_versions",
    reason:
      "Issue #1482 / sql/432. At most ONE row per tenant, by primary key, overwritten in place every time the tenant's ABAC policies change and removed with the tenant (ON DELETE CASCADE): the ceiling is the number of tenants, never a function of how many changes happen. It is a cache-invalidation token, not history. An age-based purge would be actively wrong: deleting the row makes the tenant read version 0, which is safe only because the next policy write issues a fresh value — purging it buys nothing and adds a reload."
  },
  {
    table: "awcms_channel_accounts",
    reason:
      "ADR-0148 / Issue #1140. Every row is AUTHORED by an administrator registering an external account the tenant really operates (a page, a number, a bot), never accumulated by traffic: the ceiling is the number of accounts a business connects, and an account is soft-deleted (terminal) when it is retired. Nothing in a request path or a job inserts one."
  },
  {
    table: "awcms_channel_provider_risk_acknowledgements",
    reason:
      "ADR-0148 section 7 / Issue #1142. An accountability record, not traffic: one row per act of a person accepting (or withdrawing) the risk of an UNOFFICIAL provider, written only by that person through `risk_acknowledgements.create` and stamped revoked by a holder of `risk_acknowledgements.revoke`. A unique index over ACTIVE rows allows one live acknowledgement per person, provider and text version, so the ceiling is people times text versions times deliberate revoke-and-redo cycles, a handful per tenant. It is append-only by trigger and must NOT be purged by age: deleting it would erase who accepted what and when. The person identity is anonymised on erasure, the row stays (subject-data descriptor, severed_with_subject_row)."
  },
  {
    table: "awcms_engagement_sources",
    reason:
      "ADR-0155 / Issue #1153. Every row is AUTHORED by an administrator registering a website or form channel the tenant really operates, never accumulated by traffic: the ceiling is the number of sites a business runs, a source is soft-deleted (terminal) when retired, and nothing in the public intake path inserts one. The visitor's own data lives in awcms_engagement_submissions, which has its own retention descriptor."
  },
  {
    table: "awcms_engagement_source_domains",
    reason:
      "ADR-0155 / Issue #1153. A link between a source and a tenant domain, written only by an administrator holding `sources.manage` and capped at 20 per source by the validator: the ceiling is sources times that cap. It holds no visitor data and is replaced as a set when the host list is edited."
  },
  {
    table: "awcms_social_publishing_settings",
    reason:
      "ADR-0157 / Issue #1145. One row per tenant, written only by an administrator holding `settings.configure`: the ceiling is the number of tenants. It holds two switches and no content."
  },
  {
    table: "awcms_social_publish_rules",
    reason:
      "ADR-0157 / Issue #1145. Authored by an administrator holding `rules.configure`, unique per (trigger, account) and capped at 200 per tenant by the route and the list bound; a rule is disabled, never deleted. Nothing in a request path or a job inserts one."
  },
  {
    table: "awcms_crm_lead_contact_points",
    reason:
      "ADR-0153 / Issue #1166. At most 10 per intake or edit request and one live copy of a value per lead (unique index), so bounded by leads times edits; erased in place by anonymisation. Retention is the lead's: `crm-leads:retention:sweep` (Issue #1682, sql/981) anonymises it or erases its free text with the lead, see the `crm_leads.leads` descriptor."
  },
  {
    table: "awcms_crm_lead_source_touches",
    reason:
      "ADR-0153 / Issue #1166. One row per DISTINCT source event (unique intake key; a replay writes nothing) attributed to a lead: bounded by intake. Append-only by trigger and a non-personal funnel fact. Retention is the lead's: `crm-leads:retention:sweep` (Issue #1682, sql/981) anonymises it or erases its free text with the lead, see the `crm_leads.leads` descriptor."
  },
  {
    table: "awcms_crm_lead_transitions",
    reason:
      "ADR-0153 / Issue #1166. One row per stage change of a lead, each a deliberate act (a move, a revision migration, a conversion, a reversal, a merge or its rollback), unique on (lead, sequence). Append-only by trigger: funnel counts are reproduced from it (L10), so an age-based purge would change published figures. Retention is the lead's: `crm-leads:retention:sweep` (Issue #1682, sql/981) anonymises it or erases its free text with the lead, see the `crm_leads.leads` descriptor."
  },
  {
    table: "awcms_crm_lead_assignments",
    reason:
      "ADR-0153 / Issue #1166. One row per owner change, each a deliberate act by a holder of `leads.assign`; append-only by trigger and staff stamps only. Retention is the lead's: `crm-leads:retention:sweep` (Issue #1682, sql/981) anonymises it or erases its free text with the lead, see the `crm_leads.leads` descriptor."
  },
  {
    table: "awcms_crm_lead_conversions",
    reason:
      "ADR-0153 / Issue #1166. At most one LIVE conversion per lead (unique index), each a deliberate confirmation by the customer authority or a flagged manual act, unique on its evidence reference. It is evidence of a commercial fact and is never purged by age. Retention is the lead's: `crm-leads:retention:sweep` (Issue #1682, sql/981) anonymises it or erases its free text with the lead, see the `crm_leads.leads` descriptor."
  },
  {
    table: "awcms_crm_lead_merges",
    reason:
      "ADR-0153 / Issue #1166. One row per human-reviewed merge (at most one live merge per absorbed lead, unique index), written only by a holder of `merges.manage`. It is the undo record and is never purged by age. Retention is the lead's: `crm-leads:retention:sweep` (Issue #1682, sql/981) anonymises it or erases its free text with the lead, see the `crm_leads.leads` descriptor."
  },
  {
    table: "awcms_crm_follow_up_settings",
    reason:
      "ADR-0159 / Issue #1165. One row per tenant (primary key tenant_id), written only by a holder of `rules.configure`: the ceiling is the number of tenants. It holds a switch and a cap."
  },
  {
    table: "awcms_crm_follow_up_rules",
    reason:
      "ADR-0159 / Issue #1165. AUTHORED by an administrator holding `rules.configure`, unique per (tenant, code) and listed at most 200 per tenant; nothing in a request path or a job inserts one. Never deleted: its revisions are what its tasks point at."
  },
  {
    table: "awcms_crm_follow_up_rule_revisions",
    reason:
      "ADR-0159 / Issue #1165. One row per PUBLISHED revision of an authored rule, written only by `rules.configure` and only when the definition changes (an identical definition is refused): the ceiling is administrator edits. Immutable by trigger, and must not be purged while a task names it."
  },
  {
    table: "awcms_crm_follow_up_stop_signals",
    reason:
      "ADR-0159 / Issue #1165. Append-only. A staff stop is unique per (lead, kind) (partial unique index; four staff kinds, so at most four staff rows per lead whatever the Idempotency-Key), and a lead-event stop is unique per (source event, kind), so its rows are bounded by the lead's converted, lost and merged events. Not bounded in time, and deliberately so: a stop signal is kept for as long as the lead exists because the stop must keep winning (deleting one would let a task be created for a lead that asked to be left alone). The retention sweep of the closed tasks, their actions and notifications is real now (sql/466, crm_follow_up.tasks/.task_actions/.notifications); this table is the one it leaves alone on purpose."
  },
  {
    table: "awcms_channel_provider_connections",
    reason:
      "ADR-0148 / Issue #1140. One row per authorisation an administrator granted a provider, written only through the authenticated OAuth callback or the connector that completes it. Abandoned `pending` hand-offs are failed and their authorisation-code ciphertext erased by the bounded sweep on the next authorisation start (`sweepExpiredOAuthStates`), and on the same path a connection that names an external subject and that no live account claims within 24 hours is revoked with its ciphertext (`sweepUnclaimedConnections`, ADR-0174 slice S1); a revoked row keeps no credential reference, so it is an inert few-hundred-byte record of the fact."
  },
  {
    table: "awcms_channel_secrets",
    reason:
      "ADR-0148 / Issue #1140. One row per credential an administrator wrote or a grant produced, referenced by exactly one account or connection; a revoke, a disconnect and an account deletion HARD-DELETE the ciphertext, and the PKCE/authorisation-code rows of an abandoned flow are deleted by the same bounded sweep. The ceiling is the live credential count, deliberately never retained after the credential is gone."
  },
  {
    table: "awcms_channel_account_capabilities",
    reason:
      "ADR-0148 / Issue #1140. A unique key per (account, capability) and a closed list of nine capabilities, so at most nine rows per account, upserted by an administrator and never appended."
  },
  {
    table: "awcms_channel_webhook_subscriptions",
    reason:
      "ADR-0148 / Issue #1140. Written only by an authorised administrator or a connector for an account the tenant registered; a revoked subscription is a status change on the same row. The ceiling is the number of accounts times the few callback modes a provider offers."
  },
  {
    table: "awcms_channel_account_health",
    reason:
      "ADR-0148 / Issue #1140. One row per account by primary key (tenant, account), upserted by the latest health report: the ceiling IS the account table, and a report overwrites rather than appends. The bounded history the pack mentions is deliberately not stored."
  },
  {
    table: "awcms_channel_account_assignments",
    reason:
      "ADR-0148 / Issue #1140. A unique key per (account, person): at most one row per person per account, written only by a holder of `assignments.assign`. Bounded by accounts times the tenant's staff, and removed when unassigned."
  },
  {
    table: "awcms_channel_oauth_states",
    reason:
      "ADR-0148 / Issue #1140. A single-use authorisation nonce created only by an authenticated person starting a flow, capped at ten unconsumed per person, and swept (with its PKCE verifier ciphertext) on the next start (`sweepExpiredOAuthStates`). A state a connection still references is kept until that connection is done with it. Delegated lifecycle was considered and rejected: it would need an `awcms_worker` read grant on a control-plane table that nothing else lets the worker role touch."
  },
  {
    table: "awcms_whatsapp_sender_policies",
    reason:
      "ADR-0148 section 4 / Issue #1141. At most ONE row per business scope per tenant (plus one tenant-wide row), by two partial unique indexes: a change UPDATES the row and bumps its version rather than appending, so the ceiling is the number of brands a tenant configures. Written only by an administrator holding `whatsapp_delivery.sender_policy.configure`, never by traffic or a job. An age-based purge would silently reset a brand's default sender to the deployment sender, so none is declared."
  },
  {
    table: "awcms_email_sender_policies",
    reason:
      "ADR-0151 section 2 / Issue #1160. The email twin of `awcms_whatsapp_sender_policies`: at most ONE row per business scope per tenant (plus one tenant-wide row), by two partial unique indexes; a change UPDATES the row and bumps its version, and a DELETE is refused by trigger (`sql/346`). Written only by an administrator holding `email.sender_policy.configure`, never by traffic or a job. An age-based purge would silently reset a brand's default sender to the deployment sender, so none is declared."
  },
  {
    table: "awcms_email_sender_dns_evidence",
    reason:
      "ADR-0151 Q9 / Issue #1479. One row per sender identity by primary key (tenant, account), overwritten by the latest advisory SPF/DKIM/DMARC check of `email:senders:verify`: the ceiling IS the tenant's sender identities (at most 2000 per tenant by the verify job's own read), and a check overwrites rather than appends. Closed codes and a date, no person and no address. An age-based purge would silently erase the last recorded evidence of a healthy sender that simply has not changed."
  },
  {
    table: "awcms_whatsapp_meta_templates",
    reason:
      "Issue #1143. A unique key per (WABA, template name, language): the ceiling is the templates a business registers at Meta on its own WABAs, upserted (never appended) by an operator or by a signed status webhook for an existing template. An age-based purge would silently un-approve a template still in use, refusing every message that uses it."
  },
  {
    table: "awcms_whatsapp_meta_sender_signals",
    reason:
      "Issue #1143. One row per WABA account by primary key (tenant, container account), upserted by the latest restriction or messaging-limit event: the ceiling is the tenant's WABA accounts. An age-based purge would silently lift a recorded ban or restriction."
  },
  {
    table: "awcms_site_profile",
    reason:
      "ADR-0102. At most ONE row per tenant, by primary key — the row is upserted, never appended, so the table's ceiling IS `awcms_tenants` and no request path or job can add a second. Nothing here is traffic-generated: every value is typed by an administrator on `/admin/site-profile`. An age-based purge would be actively WRONG rather than merely unnecessary, for the same reason it is wrong for `awcms_principal_preferences`: `executionMode: 'generic'` deletes by age with no status predicate, so a newsroom that set its editorial address two years ago and has not touched it since — the healthy case — would have its masthead, footer and contact block silently emptied for being OLD. The row has no natural expiry and its age says nothing about whether it is still wanted; deleting it would blank the published contact details of a live site. Erasure is not a question here either: this is the PUBLISHER's own published identity, deliberately public, not a data subject's personal data — which is exactly why the audit row for a change records which fields are set and never their values."
  },
  {
    table: "awcms_hr_commission_rules",
    reason:
      "ADR-0132 / Issue #950. Every row is AUTHORED by an administrator — a draft saved, then published — never accumulated by traffic: a tenant has a handful of rules and a version is added only when its terms actually change, so the ceiling is rules x the number of times the scheme changed. RETAINED INDEFINITELY and never purged: no retention period is asserted, because the period for commercial terms that later commission accruals cite belongs to the tenant's own counsel and no owner of that decision exists in this repository yet. An age-based purge would be actively WRONG rather than merely unnecessary: `executionMode: 'generic'` deletes purely by age with no status predicate, so it would delete the version CURRENTLY IN FORCE for any rule that has not changed in years (the healthy case). A published version is immutable and every row undeletable by trigger and by privileges (`sql/182`), the opposite of what a purge needs. A reviewed, privileged archive-then-purge job, with a retention period set by whoever owns it, is a recorded follow-up (docs/awcms/hr-payroll.md section 15)."
  },
  {
    table: "awcms_hr_commission_accruals",
    reason:
      "ADR-0132 / Issue #951. One row per (source event, employee) that a commission rule covers, written only through a permissioned, audited, idempotent call (`accruals.accrue`) or the neutral port from an authenticated adapter, and held to one row by a database unique key: growth is the number of commissionable business events, a business quantity and not a request loop (a redelivery is a no-op). RETAINED FOR THE LIFE OF THE TENANT and never purged: no retention period is asserted, because the period for records of earnings belongs to the tenant's own counsel and no owner of that decision exists in this repository. A generic age-based purge would be actively WRONG: it deletes by age with no status predicate, so it would delete accruals still pending, approved or payable, i.e. earnings not yet paid. The rows are undeletable by trigger and by privileges (`sql/188`). A reviewed, privileged archive-then-purge of PAID and VOIDED accruals, with a period set by whoever owns it, is a recorded follow-up (docs/awcms/hr-payroll.md section 15)."
  },
  {
    table: "awcms_hr_commission_transitions",
    reason:
      "ADR-0132 / Issue #951. At most one row per state an accrual enters (a unique key per accrual and target status), so at most four per accrual, written only by the accrual's own triggers: its ceiling is four times the accrual table's. RETAINED WITH ITS ACCRUAL for the life of the tenant, no period asserted (same owner and same reason as `awcms_hr_commission_accruals`); append-only by trigger and privileges, so nothing here is purged by age, and a purge would have to remove an accrual and its log together."
  },
  {
    table: "awcms_tax_rule_versions",
    reason:
      "ADR-0127. Every row is AUTHORED by an administrator — a draft saved, then published — never accumulated by traffic: a tenant has a handful of profiles and a version is added only when a rate or a rounding rule actually changes, so the ceiling is profiles x the number of times the law moved. An age-based purge would be actively WRONG rather than merely unnecessary: `executionMode: 'generic'` deletes purely by age with no status predicate, so it would delete the rule version CURRENTLY IN FORCE for any profile that has not changed in years (the healthy case), and every snapshot cites its version by foreign key, so the delete would be refused for exactly the versions that matter. A published version is also immutable and undeletable by trigger (`sql/171`), which is the opposite of what a purge needs. What DOES grow with traffic — `awcms_tax_snapshots` — carries its own `dataLifecycle` descriptor (`financial_tax`, 1826-day floor) in `tax/module.ts`."
  },
  {
    table: "awcms_principal_preferences",
    reason:
      "ADR-0095. At most ONE row per principal, by primary key — the row is upserted, never appended, so the table's ceiling IS the number of humans who have ever opened the language switcher, and it cannot exceed `awcms_principals`. Nothing in the request path inserts a second row and no job writes here at all (sql/128 grants `awcms_worker` nothing). An age-based purge would be actively wrong rather than merely unnecessary: `executionMode: 'generic'` deletes by age with no status predicate, so a reader who set Indonesian two years ago and has been happily reading it since would have their choice deleted for being OLD — the row has no natural expiry, and its age says nothing about whether it is still wanted. Erasure is answered instead by the `subjectData` descriptor in `identity_access`, on the same per-tenant boundary as `awcms_principals` itself."
  },
  {
    table: "awcms_access_policies",
    reason:
      "ADR-0078. Every row is created by an ADMINISTRATOR granting a role at a scope, never by traffic, and the active partial unique index means a subject can hold a given (role, scope) at most once at a time — so the ordinary ceiling is users x roles x scopes, all human-authored. Growth past that requires somebody granting and revoking the same thing repeatedly, which is an audit signal rather than load. An age-based purge would be actively WRONG here: `executionMode: 'generic'` deletes purely by age with no status predicate, so it would delete LIVE grants, and a revoked row is the only record that answers 'did this person have access last March' — the question an audit actually asks. Its two siblings `awcms_access_assignments` and `awcms_business_scope_assignments` sit on the predating ledger for want of the same answer; this one states it."
  },
  {
    table: "awcms_user_groups",
    reason:
      "ADR-0081. A group is created by an ADMINISTRATOR naming it, never by traffic, and the partial unique index on `group_code` means a tenant holds at most one live group per code — so the ceiling is the number of names a tenant's administrators bother to invent. An age-based purge would be actively wrong for the same reason it is wrong for `awcms_access_policies`: the rows carry grants, so deleting one by age would silently remove every authority it confers. Soft-deleted rows are retained because a group's `external_id` is what a directory will present again, and forgetting it would resurrect the group as a stranger."
  },
  {
    table: "awcms_user_group_members",
    reason:
      "ADR-0081, and bounded by the table above rather than independently: at most one row per (group, tenant user) by unique index, so its ceiling is groups x tenant users, both human-authored. It is not a log — a removed member is DELETEd, so the table holds the present rather than a history that could accumulate. What answers 'who was in this group last March' is the audit trail, which has its own retention."
  },
  {
    table: "awcms_access_policy_events",
    reason:
      "ADR-0078, and bounded by the table above rather than independently: append-only, at most three rows per policy (granted / revoked / expired), so its ceiling is a small multiple of a bound that is already human-authored. Given a retention policy it would be a grant PROVENANCE trail that forgets who widened someone's access, which is the one question the trail exists to answer — and its exact sibling `awcms_business_scope_assignment_events` has no retention either, so a rule applied here and not there would be a difference nobody could defend. Reviewed together with the live table on purpose: a table and its history treated differently is worse than either treatment."
  },
  {
    table: "awcms_principals",
    reason:
      "ADR-0085. One row per HUMAN, and bounded by a table that already exists rather than by an argument of its own: a principal is created only when an identity is, and `sql/112` derives the whole population from `SELECT DISTINCT lower(btrim(login_identifier)) FROM awcms_identities`. It therefore cannot grow faster than `awcms_identities` — which sits on the predating ledger — and is strictly SMALLER, because one human in three tenants is three identities and one principal. An age-based purge would be catastrophic rather than merely wrong: deleting a principal deletes the credential a person logs in with across every tenant at once, and the recovery is a restore, which is exactly why `awcms_app` is denied DELETE on it entirely."
  },
  {
    table: "awcms_principal_mfa_factors",
    reason:
      "ADR-0087. At most ONE live factor per human, by the partial unique index on `(principal_id, factor_type) WHERE status <> 'disabled'`, so the live population is bounded by `awcms_principals` — itself bounded by the row above. Disabled rows accumulate only when a person re-enrols or an admin resets them, which is a support event rather than traffic, and they are what the ADR keeps deliberately: `disabled_by_tenant_id` on a disabled row is the ONLY place that answers 'why did my MFA disappear', since FORCE RLS makes an audit row in the reached tenant impossible. An age-based purge would delete exactly that answer, and — worse — could delete a LIVE factor, silently turning off a person's second factor everywhere at once."
  },
  {
    table: "awcms_principal_mfa_recovery_codes",
    reason:
      "ADR-0087 + ADR-0168 A1 (`sql/442`), and bounded by `awcms_principals` rather than independently: exactly `RECOVERY_CODE_COUNT` (10) rows are written per PRINCIPAL, and every path that issues a new set deletes the principal's old one first (first-factor enrolment, `regenerate`), while `disable` and administrative reset delete it outright. A spent code is UPDATEd with `used_at`, never appended to, so the ceiling is 10 x principals and does not move with traffic. An age-based purge would delete unused codes from a live set — silently shrinking the recovery path of somebody who has not needed it yet, which is precisely the person it exists for."
  },
  {
    table: "awcms_principal_passkeys",
    reason:
      "ADR-0168 S2b (`sql/472`), bounded by `awcms_principals` the way the MFA factors two entries up are, with one difference stated rather than hidden: revoked rows are KEPT. A live credential is capped per principal at registration (ADR-0168 section 7, at most 10, enforced by the database: the `awcms_principal_passkeys_limit` trigger of `sql/550` (Issue #1608) serialises registrations per principal and refuses the eleventh; nothing writes this table before S3). A revoked row accumulates only when a person revokes a passkey or an administrator resets one — a support event, not traffic — and it is kept on purpose: the globally unique `credential_id` is what stops a revoked authenticator from ever being attached again, to the same person or another. An age-based purge would delete exactly that guarantee, and — `executionMode: 'generic'` having no status predicate — would delete LIVE passkeys for being old, silently removing a person's phishing-resistant factor everywhere at once."
  },
  {
    table: "awcms_tenant_subscriptions",
    reason:
      "ADR-0084. At most ONE row per tenant, enforced by `awcms_tenant_subscriptions_tenant_key`, so the ceiling is the tenant count — and a subscription HISTORY was deliberately not built for exactly this reason (it would be an unbounded table pretending to be configuration). The history that matters — who moved this tenant to which plan, and when — is an audit event with its own retention. An age-based purge here would delete a LIVE subscription and drop the tenant to unentitled, which is the same class of wrongness `awcms_access_policies` states one entry up."
  },
  {
    table: "awcms_tenant_entitlements",
    reason:
      "ADR-0084, and bounded twice: at most one row per (tenant, entitlement) by unique index, and the entitlement side is itself migration-authored. Rows are written by an administrator or by the PR 5.3 backfill, never by traffic. Expiry is a TIMESTAMP rather than a deletion on purpose — an expired row is inert but still answers 'was this tenant entitled last March', which is the question a billing dispute starts from, and an age-based purge would delete both the expired rows and the live ones indiscriminately."
  },
  {
    table: "awcms_invitation_policies",
    reason:
      "ADR-0082, and bounded by its PARENT rather than independently — the strongest form of that claim in this list, because the binding is a database constraint rather than an argument: the `ON DELETE CASCADE` in `sql/106` means these rows are removed exactly when `awcms_invitations` is purged, and that table carries a real `dataLifecycle` descriptor (90d default, 7d floor). A descriptor of its own would be actively wrong — `executionMode: 'generic'` deletes purely by age, so it would strip the roles off a still-pending invitation and produce an acceptance that silently grants nothing. Its own ceiling is bounded twice over anyway: at most one row per (invitation, role, scope) by unique index, and at most 20 roles per invitation by `MAX_INVITATION_ROLE_COUNT`."
  },
  {
    table: "awcms_partners",
    reason:
      "ADR-0089, and this entry repeats the AUTHORSHIP argument rather than inventing a fourth one — said plainly because the alternative is dressing a correct repeat up as a novelty. A row is written by the PLATFORM operator registering a commercial partner, never by traffic, and `awcms_partners_partner_tenant_key` is a GLOBAL unique index, so the ceiling is the number of tenants an operator has chosen to make partners: strictly fewer than the tenant count, which is itself platform-authored (ADR-0054). The reason a descriptor is not merely unnecessary but WRONG is the one this list keeps rediscovering: `executionMode: 'generic'` deletes purely by age with no status predicate, so it would deregister live partners — and every `awcms_partner_managed_tenants` row naming them is FK-bound, so the delete would either fail or, if someone 'fixed' it with a cascade, silently sever every customer engagement in the installation."
  },
  {
    table: "awcms_partner_managed_tenants",
    reason:
      "ADR-0089, and bounded by the table above rather than independently — the `awcms_user_group_members` shape, one entry class rather than a new one. At most one row per (tenant, partner) by unique index, and the partner side is FK-bound to a registry that is itself operator-authored, so the ceiling is tenants x registered partners with both factors human-authored. It is not a log: severing an engagement is a DELETE (ADR-0089 chose hard delete precisely so no dead mapping can be resurrected by a bug), so the table holds the present, and 'who reached into this tenant last March' is answered by `awcms_audit_events` with its own retention. An age-based purge would delete LIVE engagements, which for the partner surface PR 8.4 builds means access disappearing mid-support-case with no revocation anybody performed."
  },
  {
    table: "awcms_sensitive_read_windows",
    reason:
      "Issue #978 / hr-payroll.md PS-18. At most ONE row per (tenant, actor, module, kind), by primary key, and a later window OVERWRITES the row in place rather than adding one: the ceiling is actors x registered sensitive-read kinds (a handful), never a function of how many reads happen. It is a working counter, not evidence - the evidence is the audit row the same call writes to `awcms_audit_events`, which has its own retention - and it holds no amount, no name and no record id, only a count. An age-based purge would be actively WRONG rather than merely unnecessary: `executionMode: 'generic'` deletes by age with no status predicate, so it would delete the counter of an actor who is reading RIGHT NOW, the next read would see no window and write a fresh opening audit row, and the coalescing that stops the log flooding would break exactly for the heaviest readers. The application role holds no DELETE on it (sql/224)."
  },
  {
    table: "awcms_email_test_recipients",
    reason:
      "Issue #1627 / sql/490. Every row is AUTHORED by a holder of `email.test_recipients.manage` adding an address a test email may be sent to, never accumulated by traffic, and the route refuses a 26th row per tenant (a constant, counted under a per-tenant advisory lock so parallel adds cannot pass it): the ceiling is 25 times the number of tenants. A row is removed by the same person with a hard DELETE (audited, masked address only); the request role holds no UPDATE. It stores a hash and a masked form, never an address, and nothing in a request path or a job inserts one on its own. An age-based purge would be wrong: it would silently stop a deliberately allowed address from receiving a test."
  },
  {
    table: "awcms_profile_entity_links",
    reason:
      "Issue #1688, class 'Identitas & akun' (owner decision 2026-12-06). NOTHING in src/ or scripts/ inserts, updates or deletes a row today (the module only reads it, identifier-directory.ts), so the table cannot grow at runtime and a module-level refusal is impossible because no module code writes it. It is a reserved association map, one row per (tenant, module, entity type, entity) by unique index, so if a writer is added the ceiling is the number of linked business entities, never traffic. Policy: kept while the profile exists and removed with it; a subject erasure hard-deletes the rows of the profile (ADR-0094), including the approved 90-day anonymisation of an account's profile (Issue #1834). The row holds an association, no name and no identifier. When a writer is added it must declare its own removal path."
  }
];

/**
 * The tables that existed when this rule landed. **May only shrink.**
 *
 * Not a judgement about any of them — the opposite. Nobody asked the retention
 * question of these, and this gate does not pretend to answer it retroactively.
 * What it does is make the next table unable to skip the question.
 */
export const TABLES_PREDATING_THE_RULE: readonly string[] = [
  "awcms_abac_policies",
  "awcms_auth_providers",
  "awcms_bff_clients",
  "awcms_blog_ad_placements",
  "awcms_blog_ads",
  "awcms_blog_internal_tag_link_settings",
  "awcms_blog_menu_items",
  "awcms_blog_menus",
  "awcms_blog_pages",
  "awcms_blog_post_terms",
  "awcms_blog_posts",
  "awcms_blog_redirects",
  "awcms_blog_revisions",
  "awcms_blog_settings",
  "awcms_blog_templates",
  "awcms_blog_terms",
  "awcms_blog_theme_settings",
  "awcms_blog_widgets",
  "awcms_business_scope_assignment_events",
  "awcms_comments_moderation_events",
  "awcms_comments_reports",
  "awcms_comments_settings",
  "awcms_comments_threads",
  "awcms_data_lifecycle_archive_manifests",
  "awcms_data_lifecycle_cursors",
  "awcms_data_lifecycle_legal_holds",
  "awcms_domain_event_activity_daily",
  "awcms_domain_event_consumer_effects",
  "awcms_domain_event_consumer_state",
  "awcms_domain_event_replays",
  "awcms_domain_events",
  "awcms_email_templates",
  "awcms_idn_admin_regions",
  "awcms_idn_region_datasets",
  "awcms_media_library_tenant_state",
  "awcms_module_dependencies",
  "awcms_module_health_checks",
  "awcms_module_jobs",
  "awcms_module_navigation",
  "awcms_module_settings",
  "awcms_modules",
  "awcms_news_portal_ad_placements",
  "awcms_news_portal_homepage_sections",
  "awcms_offices",
  "awcms_reporting_export_runs",
  "awcms_reporting_projection_cursors",
  "awcms_reporting_projection_metrics",
  "awcms_reporting_projection_state",
  "awcms_reporting_rebuild_runs",
  "awcms_reporting_reconciliation_runs",
  "awcms_reporting_scheduled_exports",
  "awcms_role_permissions",
  "awcms_roles",
  "awcms_seo_redirect_settings",
  "awcms_seo_redirects",
  "awcms_seo_tenant_settings",
  "awcms_setup_state",
  "awcms_sidebar_menu_items",
  "awcms_sidebar_menu_types",
  "awcms_site_search_index_runs",
  "awcms_site_search_settings",
  "awcms_sync_aggregate_versions",
  "awcms_sync_conflicts",
  "awcms_sync_inbox",
  "awcms_sync_nodes",
  "awcms_sync_push_batches",
  "awcms_tenant_domains",
  "awcms_tenant_mfa_policies",
  "awcms_tenant_modules",
  "awcms_tenant_settings",
  "awcms_tenant_status_transitions",
  "awcms_tenants",
  "awcms_theming_config_versions",
  "awcms_theming_preview_sessions",
  "awcms_theming_tenant_state",
  "awcms_visitor_daily_rollups",
  "awcms_workflow_decisions",
  "awcms_workflow_definitions",
  "awcms_workflow_join_arrivals",
  "awcms_workflow_tasks"
];

export type CoverageInput = {
  tables: readonly string[];
  described: readonly string[];
  boundedByDesign: readonly { table: string; reason: string }[];
  ledger: readonly string[];
  /** Derived by `deriveSealedTables` — no role holds INSERT in `sql/`. */
  sealed: readonly string[];
};

export type CoverageProblem = { table: string; message: string };

/**
 * Five ways this can be wrong, and every one of them fails the gate. Four of
 * them are about the LEDGER rather than the tables — a one-way list that is
 * allowed to rot is just a list.
 */
export function findCoverageProblems(input: CoverageInput): CoverageProblem[] {
  const tables = new Set(input.tables);
  const described = new Set(input.described);
  const ledger = new Set(input.ledger);
  const sealed = new Set(input.sealed);
  const bounded = new Map(
    input.boundedByDesign.map((entry) => [entry.table, entry.reason])
  );
  const problems: CoverageProblem[] = [];

  for (const table of input.tables) {
    if (
      described.has(table) ||
      sealed.has(table) ||
      bounded.has(table) ||
      ledger.has(table)
    ) {
      continue;
    }

    problems.push({
      table,
      message:
        `\`${table}\` ada di \`sql/\` tetapi tidak pernah menjawab pertanyaan retensi. ` +
        "Deklarasikan deskriptor `dataLifecycle` di modul pemiliknya, atau — bila " +
        "pertumbuhannya memang dibatasi sesuatu selain waktu — tambahkan ke " +
        "`BOUNDED_BY_DESIGN` beserta alasannya. `TABLES_PREDATING_THE_RULE` " +
        "TERTUTUP untuk tabel baru."
    });
  }

  for (const table of input.ledger) {
    if (!tables.has(table)) {
      problems.push({
        table,
        message:
          `\`${table}\` ada di \`TABLES_PREDATING_THE_RULE\` tetapi tidak ada lagi di \`sql/\`. ` +
          "Hapus entrinya — ledger yang memuat tabel hantu berhenti bisa dipercaya " +
          "sebagai hitungan utang."
      });
      continue;
    }

    if (described.has(table)) {
      problems.push({
        table,
        message:
          `\`${table}\` kini punya deskriptor \`dataLifecycle\` DAN masih ada di ` +
          "`TABLES_PREDATING_THE_RULE`. Hapus entri ledger-nya di PR yang sama — " +
          "ledger ini hanya boleh MENYUSUT, dan utang yang sudah dibayar tetapi " +
          "masih tercatat membuat angkanya bohong."
      });
      continue;
    }

    if (sealed.has(table)) {
      problems.push({
        table,
        message:
          `\`${table}\` kini TERSEGEL — tidak ada satu pun role yang memegang INSERT ` +
          "atasnya di `sql/`, sehingga barisnya tidak bisa bertambah saat runtime — " +
          "DAN masih tercatat di `TABLES_PREDATING_THE_RULE`. Hapus entri ledger-nya " +
          "di PR yang sama: utang yang sudah dibayar tetapi masih tercatat membuat " +
          "angkanya bohong, persis seperti entri yang sudah punya deskriptor."
      });
    }
  }

  for (const [table, reason] of bounded) {
    if (!tables.has(table)) {
      problems.push({
        table,
        message: `\`${table}\` ada di \`BOUNDED_BY_DESIGN\` tetapi tidak ada di \`sql/\`.`
      });
    }

    if (reason.trim().length === 0) {
      problems.push({
        table,
        message:
          `\`${table}\` dikecualikan lewat \`BOUNDED_BY_DESIGN\` tanpa alasan. ` +
          "Pengecualian tanpa alasan lebih buruk daripada tidak ada gerbang."
      });
    }

    if (ledger.has(table)) {
      problems.push({
        table,
        message:
          `\`${table}\` ada di \`BOUNDED_BY_DESIGN\` DAN di \`TABLES_PREDATING_THE_RULE\`. ` +
          "Dua jawaban untuk satu pertanyaan — pilih satu."
      });
    }

    if (sealed.has(table)) {
      problems.push({
        table,
        message:
          `\`${table}\` dikecualikan lewat \`BOUNDED_BY_DESIGN\`, padahal \`sql/\` SUDAH ` +
          "menjawabnya: tidak ada role yang memegang INSERT atasnya, jadi barisnya tidak " +
          "bisa bertambah saat runtime. Hapus entri prosanya — sebuah kalimat yang " +
          "mengulang apa yang sudah ditegakkan database bukan pendapat kedua, melainkan " +
          "salinan yang bisa basi ketika grant-nya berubah dan kalimatnya tidak."
      });
    }
  }

  return problems;
}

export function collectTables(): string[] {
  return deriveTableRlsStates(loadMigrations()).map((state) => state.table);
}

/**
 * Both registries — a table has answered the question wherever its descriptor
 * lives (ADR-0076).
 *
 * Reading only `listModules()` here was correct while modules were the only
 * source. Left that way after the infrastructure registry landed, it would have
 * counted `awcms_edge_cache_purges` as undescribed while its descriptor sat
 * right there — a gate telling the truth about the wrong thing.
 */
export function collectDescribedTables(): string[] {
  return [
    ...listModules().flatMap((module) =>
      (module.dataLifecycle ?? []).map((descriptor) => descriptor.tableName)
    ),
    ...INFRASTRUCTURE_LIFECYCLE_DESCRIPTORS.map(
      (descriptor) => descriptor.tableName
    )
  ];
}

/**
 * The derived pass, against the real `sql/` tree.
 *
 * Exported so the tests can assert the DERIVATION rather than a copy of its
 * output — including the counter-example (`awcms_idn_admin_regions`) that made
 * an earlier, `awcms_app`-only version of this idea unsound.
 */
export function collectSealedTables(
  tables: readonly string[]
): ReturnType<typeof deriveSealedTables> {
  return deriveSealedTables({
    migrations: loadMigrations(),
    tables
  });
}

/**
 * Descriptor-declared `exemptions.boundedByDesign` (Issue #1467), validated under
 * the central ceiling and appended to the central list. Nothing declared means
 * the central list alone, exactly as before.
 */
export function collectBoundedByDesign(tables: readonly string[]): {
  entries: { table: string; reason: string }[];
  problems: CoverageProblem[];
} {
  const { valid, problems } = validateModuleExemptions(
    listModules(),
    {
      tables: new Set(tables),
      centralBounded: new Set(BOUNDED_BY_DESIGN.map((entry) => entry.table)),
      centralBoundedLedger: new Set(TABLES_PREDATING_THE_RULE),
      moduleOwnsTable,
      fileExists
    },
    "boundedByDesign"
  );

  return {
    entries: [...BOUNDED_BY_DESIGN, ...valid.boundedByDesign],
    problems: problems.map((problem) => ({
      table: problem.module,
      message: problem.message
    }))
  };
}

function main(): void {
  const tables = collectTables();
  const described = collectDescribedTables();
  const { sealed, refusal } = collectSealedTables(tables);
  const bounded = collectBoundedByDesign(tables);
  const problems = findCoverageProblems({
    tables,
    described,
    boundedByDesign: bounded.entries,
    ledger: TABLES_PREDATING_THE_RULE,
    sealed
  });

  problems.push(...bounded.problems);

  // Printed before the findings, because it CAUSES them: a refused derivation
  // reports every sealed table as unanswered, and the list of names would send
  // a reader looking for a retention bug that is not there.
  if (refusal) {
    console.error(
      `data-lifecycle:table-coverage:check — derivasi ditolak: ${refusal}`
    );
  }

  if (problems.length === 0) {
    console.log(
      `data-lifecycle:table-coverage:check OK — ${tables.length} tabel: ` +
        `${described.length} berdeskriptor, ${sealed.length} tersegel (tak ada role ` +
        `pemegang INSERT), ${bounded.entries.length} dikecualikan beralasan ` +
        `(${bounded.entries.length - BOUNDED_BY_DESIGN.length} dari deskriptor), ` +
        `${TABLES_PREDATING_THE_RULE.length} utang warisan (hanya boleh menyusut).`
    );
    return;
  }

  console.error("data-lifecycle:table-coverage:check GAGAL —");
  for (const problem of problems) {
    console.error(`  ${problem.message}`);
  }

  process.exitCode = 1;
}

if (import.meta.main) {
  main();
}
