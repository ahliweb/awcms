#!/usr/bin/env bun
/**
 * `bun run modules:table-writes:check` — ADR-0013 §6, "no shared-table write".
 *
 * Every `awcms_*` table is written by at most ONE module, or the sharing is in
 * the reviewed exception list below.
 *
 * ## The rule was cited but never enforced
 *
 * `_shared/module-contract.ts` invokes "ADR-0013 §6 no shared-table write" FOUR
 * separate times — in the docs for `dataLifecycle`, `searchSources`,
 * `commentableResources`, and `reportingProjections` — as the reason each of
 * those seams passes DECLARATIVE metadata to a central engine instead of
 * letting one module reach into another's schema. Each of those seams honours
 * it. Nothing checked the hand-written SQL everywhere else, and six tables were
 * being written by more than one module when this landed.
 *
 * The concrete cost was already visible in the smallest possible form:
 * `identity_access` had two independent `INSERT INTO awcms_profiles` sites
 * (JIT provisioning #185 and self-registration approval #276) that had drifted
 * apart on `verification_status`, so two accounts created minutes apart got
 * different verification postures for reasons nobody had decided. Both now go
 * through `profile_identity`'s own `createPersonProfileForIdentity`.
 *
 * ## Ownership is derived, not declared
 *
 * There is no `tables:` field in `ModuleDescriptor` and this gate deliberately
 * does not add one. The rule is "at most one writer", which is a property of
 * the code as written — so the writers ARE the evidence, and a new table needs
 * no registration to be covered. That also means the gate cannot go stale in
 * the dangerous direction: a table nobody registered is not a table nobody
 * checks.
 *
 * ## What it can and cannot see (stated, not silently dropped)
 *
 * It matches LITERAL table names in `INSERT INTO` / `UPDATE` / `DELETE FROM`.
 * It therefore does NOT see `data_lifecycle`'s bounded purge or `reporting`'s
 * projection workers, which write `${tableName}` interpolated from a
 * descriptor. That is the correct blind spot rather than a gap: those engines
 * touch only what the OWNING module declared, which is the very mechanism
 * ADR-0013 §6 prescribes, and `data-lifecycle:registry:check` /
 * `reporting:projections:registry:check` already gate the declarations. What is
 * left over — a hand-written INSERT naming another module's table — is exactly
 * the undeclared coupling this exists to catch.
 *
 * ## Tooling exceptions are per FILE (Issue #1902)
 *
 * The rolled-back readiness probes under `scripts/**` write module-owned tables
 * on purpose. Each such permission names ONE exact script path, one table, and
 * a reason; the list is derived from this scanner's own inventory. A new script
 * writing a table that already has a tooling exception is a finding until it is
 * named, and an entry whose file is missing, no longer writes the table, is not
 * an exact path (glob or directory) or is not needed is red too
 * (`findToolingExceptionProblems`).
 *
 * Pure: reads `listModules()` and the source tree. No database, no network.
 */
import { existsSync } from "node:fs";

import { listModules } from "../src/modules";
import { collectClaims, resolveOwner, routeOf } from "./validate-module-routes";
import { stripComments } from "./lib/source-text";

/** `INSERT INTO x` / `UPDATE x` / `DELETE FROM x`, table name captured. */
const WRITE_PATTERN =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(awcms_\w+)/gi;

const SOURCE_GLOBS = ["src/**/*.ts", "src/**/*.astro", "scripts/**/*.ts"];

/**
 * Owners that are not modules. Named so a violation reads as a sentence.
 *
 * `INFRASTRUCTURE` is exported because `data-lifecycle:registry:check`
 * (ADR-0076) decides who may hold an infrastructure lifecycle descriptor by
 * comparing against this exact literal. Passing it rather than re-typing it
 * there is deliberate: two copies of the string would drift, and the drift
 * would show up as a gate that quietly matches nothing.
 */
export const INFRASTRUCTURE_OWNER = "(src/lib infrastructure)";
const INFRASTRUCTURE = INFRASTRUCTURE_OWNER;
export const TOOLING_OWNER = "(scripts tooling)";
const TOOLING = TOOLING_OWNER;
const UNCLAIMED_ROUTE = "(unclaimed route)";

export type TableWriter = {
  owner: string;
  file: string;
};

export type SharedTableWrite = {
  table: string;
  owners: string[];
  writers: TableWriter[];
};

export type DocumentedException = {
  table: string;
  /**
   * The EXTRA writer being forgiven — never the table's real owner. Subtracted
   * from the owner set before the one-writer rule is applied, so the exception
   * buys exactly one more writer on exactly one table.
   *
   * The obvious alternative — listing every owner allowed to touch the table —
   * was written first and was wrong: naming `tenant_admin`, `profile_identity`
   * and `identity_access` together on `awcms_profiles` to excuse bootstrap also
   * silently re-permitted the `identity_access` write this change removed. The
   * gate's own test caught it. An exception must forgive a known writer, not
   * open a table to a group.
   */
  excusedOwner: string;
  /**
   * The ONE file the exception forgives, as an exact repository path (no glob,
   * no directory). REQUIRED when `excusedOwner` is `(scripts tooling)`: that
   * owner is every script, so an exception without a file would forgive a
   * script nobody reviewed (the #1840 audit: "per table, not per file";
   * Issue #1902). A tooling entry without it forgives NOTHING, and
   * `findToolingExceptionProblems` reports it. Optional for module owners.
   */
  excusedFile?: string;
  reason: string;
};

/**
 * One reviewed tooling writer: ONE file, the tables it writes inside its
 * rolled-back probe, and why. Expands to one `DocumentedException` per table so
 * the gate and its problem report stay per (table, file).
 */
function toolingProbe(
  excusedFile: string,
  tables: readonly string[],
  reason: string
): DocumentedException[] {
  return tables.map((table) => ({
    table,
    excusedOwner: TOOLING,
    excusedFile,
    reason
  }));
}

const SECURITY_READINESS = "scripts/security-readiness.ts";

/**
 * Sharing that is real, intentional, and cannot be removed without making
 * something else worse. Each needs a reason a reviewer can disagree with — an
 * entry without one is worse than no gate.
 *
 * Tooling entries are per FILE and per table (Issue #1902): the data below is
 * the inventory of the scripts that really write each table, produced by this
 * gate's own scanner. Adding a script that writes a table already listed here
 * is a finding until it is named, with a reason.
 */
export const DOCUMENTED_EXCEPTIONS: readonly DocumentedException[] = [
  ...[
    "awcms_profiles",
    "awcms_identities",
    "awcms_tenant_users",
    "awcms_roles",
    "awcms_role_permissions",
    "awcms_access_assignments",
    // ADR-0078 moved the owner grant here. The exception moves WITH it rather
    // than being added beside it: leaving the old table listed after nothing
    // writes it would excuse a writer that no longer exists, and `sql/102` did
    // not change who bootstraps a tenant — only which table records it.
    "awcms_access_policies",
    "awcms_access_policy_events"
  ].map((table) => ({
    table,
    excusedOwner: "tenant_admin",
    reason:
      "`tenant_admin/application/platform-bootstrap.ts` is the one-time setup " +
      "wizard: it creates tenant, office, owner profile, identity, tenant-user, " +
      "role, and access assignment in a SINGLE transaction, before any of those " +
      "modules can be reached through their normal surfaces (there is no tenant " +
      "to scope to and no owner to authorize as until it finishes). Its own " +
      "header records the same decision and why it is not a `dependencies` " +
      "edge: declaring one would wrongly imply `tenant_admin` cannot function " +
      "without the other two enabled. Confined to that ONE file — a second " +
      "bootstrap-shaped writer is a finding, not a precedent."
  })),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_tenants",
      "awcms_channel_secrets",
      "awcms_channel_provider_connections",
      "awcms_channel_accounts",
      "awcms_channel_account_capabilities"
    ],
    "`scripts/security-readiness.ts` `probeSocialDispatchSecretVisibility` " +
      "(Issue #1145, M-1 of the PR #1261 audit) seeds a throwaway tenant and " +
      "negative channel rows inside ONE transaction that it ALWAYS rolls back " +
      "(it throws a sentinel), assumes `awcms_social_dispatch`, and proves the " +
      "role sees exactly one secret. `probeEmailProviderEventRetentionFloor` " +
      "(Issue #1161, M-3 of the PR #1272 audit) seeds a throwaway tenant and a " +
      "Mailketing account the same way. Nothing either writes is ever " +
      "committed, so each is a behavioural probe of a row policy, not a second " +
      "writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_crm_follow_up_tasks",
      "awcms_crm_follow_up_task_actions",
      "awcms_crm_follow_up_notifications"
    ],
    "`scripts/security-readiness.ts` `probeCrmFollowUpRetentionFloors` " +
      "(Issue #1485) seeds a throwaway tenant and back-dated follow-up tasks, " +
      "actions and notifications inside ONE transaction that it ALWAYS rolls " +
      "back (it throws a sentinel), assumes `awcms_worker`, and proves the " +
      "retention DELETE removes exactly the three rows past their window. " +
      "Nothing it writes is ever committed, so it is a behavioural probe of " +
      "the floors, not a second writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_comments_threads",
      "awcms_comments_comments",
      "awcms_comments_reports"
    ],
    "`scripts/security-readiness.ts` `probeCommentsReportRetentionFloors` " +
      "(Issue #1933) seeds a throwaway tenant, thread and comment and abuse " +
      "reports of several ages and statuses inside ONE transaction that it " +
      "ALWAYS rolls back (it throws a sentinel), assumes `awcms_worker`, and " +
      "proves the sql/985 guard, column grants and DELETE floor allow exactly " +
      "the writes the report retention makes and refuse the rest. Nothing it " +
      "writes is ever committed, so it is a behavioural probe of the floors, " +
      "not a second writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    ["awcms_visitor_sessions"],
    "`scripts/security-readiness.ts` `probeVisitorSessionRetentionFloors` " +
      "(Issue #1686) seeds a throwaway tenant and visitor sessions idle for 10, " +
      "100 and 400 days inside ONE transaction that it ALWAYS rolls back (it " +
      "throws a sentinel), assumes `awcms_worker`, and proves the sql/610 guard, " +
      "column grant and DELETE floor allow exactly the writes the retention " +
      "purge makes and refuse the rest. Nothing it writes is ever committed, " +
      "so it is a behavioural probe of the floors, not a second writer of this " +
      "table."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_site_profile",
      "awcms_blog_settings",
      "awcms_news_media_purge_tombstones"
    ],
    "`scripts/security-readiness.ts` `probeMediaRegistryRetentionFloors` " +
      "(Issue #1819) seeds a throwaway tenant, media registry rows aged on the " +
      "database clock, and ONE referencing row here (a site profile logo, a " +
      "settings document that mentions a media id) inside ONE transaction that " +
      "it ALWAYS rolls back (it throws a sentinel), assumes `awcms_worker`, and " +
      "proves the sql/870 floor refuses to delete a referenced row. Nothing it " +
      "writes is ever committed, so it is a behavioural probe of the floor, not " +
      "a second writer of this table."
  ),
  ...toolingProbe(
    "scripts/lib/workflow-retention-readiness.ts",
    [
      "awcms_tenants",
      "awcms_data_lifecycle_legal_holds",
      "awcms_workflow_definitions",
      "awcms_workflow_instances",
      "awcms_workflow_tasks",
      "awcms_workflow_task_assignments",
      "awcms_workflow_decisions",
      "awcms_workflow_join_arrivals",
      "awcms_omes_operation_requests",
      "awcms_workflow_delegations"
    ],
    "`probeWorkflowRetentionExpand` and `probeWorkflowPurge` (Issue #1818, ADR-0185) seed a " +
      "throwaway tenant, an active definition, instances finished at " +
      "chosen ages and delegations (S4, sql/956) inside ONE transaction that it ALWAYS rolls back (it " +
      "throws a sentinel), and proves the completion clock and the " +
      "eligibility function behave as sql/755 and sql/759 require. Nothing " +
      "it writes is ever committed, so it is a behavioural probe, not a " +
      "second writer of these tables. (The pinned bodies of the definer " +
      "functions in the same file also spell INSERT INTO and DELETE FROM as " +
      "string literals compared with pg_proc.prosrc; they write nothing.)"
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_sessions",
      "awcms_mfa_challenges",
      "awcms_session_handoff_codes",
      "awcms_oidc_auth_requests"
    ],
    "`scripts/security-readiness.ts` `probeTemporaryCredentialRetentionFloors` " +
      "(Issue #1833) seeds back-dated rows of the four temporary-credential " +
      "tables in a throwaway tenant, plus one row of another tenant, inside ONE " +
      "transaction that it ALWAYS rolls back (it throws a sentinel), with the " +
      "foreign keys suspended (`session_replication_role = replica`, " +
      "superuser-only and reset before the role switch), assumes " +
      "`awcms_worker`, and proves the sql/860 RESTRICTIVE DELETE floors let an " +
      "unconditional DELETE remove exactly the rows expired for more than 30 " +
      "days. Nothing it writes is ever committed, so it is a behavioural probe " +
      "of the floors, not a second writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_access_policies",
      "awcms_roles",
      "awcms_subject_requests",
      // The same probe seeds five accounts of the throwaway tenant (and one of
      // another) to prove the 90-day anonymisation sweep.
      "awcms_profiles",
      "awcms_identities",
      "awcms_tenant_users"
    ],
    "`scripts/security-readiness.ts` `probeRetentionAnonymizationSweep` " +
      "(Issue #1834) seeds a throwaway tenant (an owner role, one owner grant, " +
      "five accounts and one of another tenant) and lets the retention " +
      "proposer (sql/881) open one request in it, inside ONE transaction that " +
      "it ALWAYS rolls back (it throws a sentinel), to prove 89 versus 91 " +
      "days, the last-administrator rule and the tenant binding as " +
      "`awcms_worker`. Nothing it writes is ever committed, so it is a " +
      "behavioural probe, not a second writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_data_lifecycle_legal_holds",
      "awcms_profile_entity_links",
      "awcms_profile_identifiers"
    ],
    "`scripts/security-readiness.ts` `probeRetainedProfileAnonymization` " +
      "(Issue #1843) seeds a throwaway tenant (a profile deleted 91 days ago " +
      "with one identifier, younger and live ones, one an account refers to, " +
      "one of another tenant, and one active legal hold) inside ONE " +
      "transaction that it ALWAYS rolls back (it throws a sentinel), and " +
      "proves as the owner role and as `awcms_worker` that sql/940 anonymises " +
      "exactly the due rows and nothing else. Nothing it writes is ever " +
      "committed, so it is a behavioural probe, not a second writer of these " +
      "tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_contact_link_evidence",
      "awcms_crm_lead_contact_points",
      "awcms_crm_lead_conversions",
      "awcms_crm_lead_extensions",
      "awcms_crm_lead_merges",
      "awcms_crm_lead_milestones",
      "awcms_crm_lead_notes",
      "awcms_crm_lead_transitions",
      "awcms_crm_leads",
      "awcms_crm_leads_settings",
      "awcms_crm_pipeline_revisions",
      "awcms_crm_pipeline_stages",
      "awcms_crm_pipelines"
    ],
    "`scripts/security-readiness.ts` `probeCrmLeadRetention` (Issue #1682) " +
      "seeds a throwaway tenant (a pipeline, leads of several ages and classes " +
      "with their contact points, reasons, notes and a conversion, one active " +
      "legal hold, and a due lead of ANOTHER tenant) inside ONE transaction that " +
      "it ALWAYS rolls back (it throws a sentinel), with the foreign keys and " +
      "triggers suspended only while seeding (`session_replication_role`, " +
      "superuser-only and restored before the role switch), and proves as the " +
      "owner role and as `awcms_worker` that sql/981 anonymises exactly the due " +
      "leads and erases only the free text of a converted one, or its name and " +
      "contacts when the tenant set a period (Issue #2338). The same table " +
      "names also appear in the pinned BODY of the sweep function (a string the " +
      "scanner reads as SQL). Nothing it writes is ever committed, so it is a " +
      "behavioural probe, not a second writer of these tables."
  ),
  ...toolingProbe(
    "scripts/lib/crm-lead-intake-readiness.ts",
    [
      "awcms_crm_lead_intake_rules",
      "awcms_crm_lead_source_touches",
      "awcms_crm_lead_transitions",
      "awcms_crm_leads",
      "awcms_crm_leads_settings",
      "awcms_crm_pipeline_revisions",
      "awcms_crm_pipeline_stages",
      "awcms_crm_pipelines",
      "awcms_engagement_sources",
      "awcms_engagement_submissions",
      // The inbound-message probe (`probeCrmLeadInboundIntake`, sql/945) seeds
      // contacts and message receipts of a throwaway tenant; rolled back too.
      "awcms_telegram_engagement_consents",
      "awcms_telegram_engagement_contacts",
      "awcms_telegram_engagement_inbound",
      // The throwaway tenant and the identity rows the probe seeds so a lead
      // can name a profile / a tenant user; rolled back with the rest.
      "awcms_identities",
      "awcms_profiles",
      "awcms_tenant_users",
      "awcms_tenants"
    ],
    "`scripts/lib/crm-lead-intake-readiness.ts` `probeCrmLeadWebsiteIntake` " +
      "(Issue #1674, sql/720) seeds a throwaway tenant, a website source, " +
      "submissions in every state that matters, the module switch and one intake " +
      "rule (the rule table included), plus the pipeline, stages and leads the " +
      "decision acts on and the tenant, profile and account rows they hang " +
      "from, inside ONE transaction that it ALWAYS rolls back (it throws a " +
      "sentinel), with the foreign keys and triggers suspended only while " +
      "seeding (`session_replication_role`, superuser-only and restored before " +
      "any role is assumed), and proves as `awcms_worker` and as the owner role " +
      "that the intake function and its floors behave. " +
      "`probeCrmLeadInboundIntake` (Issue #1674, sql/945) does the same for " +
      "the inbound-message writer, seeding Telegram contacts and message " +
      "receipts of a throwaway tenant. Nothing it writes is " +
      "ever committed, so it is a behavioural probe, not a second writer of " +
      "these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    ["awcms_email_provider_events"],
    "`scripts/security-readiness.ts` `probeEmailProviderEventRetentionFloor` " +
      "(Issue #1161, M-3 of the PR #1272 audit) seeds a throwaway tenant, a " +
      "Mailketing account, a callback and four back-dated quarantine rows inside " +
      "ONE transaction that it ALWAYS rolls back (it throws a sentinel), assumes " +
      "`awcms_worker`, and proves the retention DELETE removes exactly the two " +
      "rows past their window. Nothing it writes is ever committed, so it is a " +
      "behavioural probe of the floor, not a second writer of this table."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_channel_webhook_subscriptions",
      "awcms_whatsapp_service_windows",
      "awcms_whatsapp_webhook_receipts",
      "awcms_whatsapp_media_requests",
      // sql/394 (#1298 audit LOW-1): the same probe also seeds a fresh sent, an
      // old queued and an aged failed message, to prove the worker's queue
      // DELETE floor; rolled back with the rest.
      "awcms_whatsapp_messages"
    ],
    "`scripts/security-readiness.ts` `probeWorkerPurgeDeleteFloors` (Issue " +
      "#1143, L-2 of the PR #1267 review) seeds one fresh and one aged window " +
      "and webhook receipt (and the subscription a receipt references) inside " +
      "ONE transaction that it ALWAYS rolls back (it throws a sentinel), " +
      "assumes `awcms_worker`, and proves the role can delete exactly the aged " +
      "rows. `probeEmailProviderEventRetentionFloor` (Issue #1161) seeds a " +
      "callback subscription the same way. Nothing it writes is ever " +
      "committed, so it is a behavioural probe of the purge-only DELETE " +
      "policies, not a second writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    [
      "awcms_social_publications",
      "awcms_social_publish_jobs",
      "awcms_social_publish_attempts",
      "awcms_channel_account_health",
      "awcms_audit_events",
      "awcms_domain_events",
      "awcms_domain_event_deliveries"
    ],
    "`scripts/security-readiness.ts` `probeSocialDispatchWriteBoundary` " +
      "(Issue #1146, sql/373; the #1145 credential-path review, sql/426 and " +
      "sql/427) seeds a throwaway tenant, a publication and jobs, " +
      "then, as `awcms_social_dispatch`, attempts the legitimate and the " +
      "forbidden writes (each in a savepoint) inside ONE transaction that it " +
      "ALWAYS rolls back (it throws a sentinel). Nothing it writes is ever " +
      "committed: a behavioural probe of the role's RESTRICTIVE write " +
      "policies, not a second writer of these tables."
  ),
  ...toolingProbe(
    SECURITY_READINESS,
    ["awcms_blog_posts", "awcms_news_media_objects"],
    "`scripts/security-readiness.ts` `probeSocialSourceRecheck` (Issue " +
      "#1145, ADR-0157 L8, sql/386) seeds two throwaway tenants with articles " +
      "and media objects in every state that matters INSIDE one transaction it " +
      "ALWAYS rolls back (it throws a sentinel), then, as " +
      "`awcms_social_dispatch`, asks the two SECURITY DEFINER re-check " +
      "functions for their verdicts and proves a direct read is refused. " +
      "Nothing it writes is ever committed: a behavioural probe of the " +
      "functions, not a second writer of posts or media."
  ),
  ...toolingProbe(
    "scripts/lib/worker-secret-probe.ts",
    [
      "awcms_tenants",
      "awcms_channel_accounts",
      "awcms_channel_provider_connections",
      "awcms_channel_secrets"
    ],
    "`scripts/lib/worker-secret-probe.ts` (used by `security:readiness`, Issue #1160 " +
      "audit M3) seeds one throwaway tenant, accounts, a connection and secrets " +
      "INSIDE a transaction it always rolls back, then reads them as " +
      "`awcms_worker` to measure the worker's real secret visibility. Nothing is " +
      "ever committed: it is a behavioural probe of a row policy, not a second " +
      "writer of tenant or channel-account data."
  ),
  ...toolingProbe(
    "scripts/lib/telegram-engagement-dispatch-probe.ts",
    [
      "awcms_tenants",
      "awcms_channel_secrets",
      "awcms_channel_accounts",
      "awcms_channel_account_health",
      "awcms_domain_events",
      "awcms_domain_event_deliveries",
      "awcms_telegram_engagement_endpoints",
      "awcms_telegram_engagement_contacts",
      // The probe's `refused(...)` forged-opt-in attempt, run as the dispatch
      // role. It is NOT a seed: the database is expected to refuse it, and the
      // probe records a finding if it succeeds.
      "awcms_telegram_engagement_consents"
    ],
    "`scripts/lib/telegram-engagement-dispatch-probe.ts` (used by " +
      "`security:readiness`, Issue #1156, M-A/M-B of the PR #1260 re-audit) seeds " +
      "two throwaway tenants, channel secrets, customer bot accounts, webhook " +
      "endpoints and contacts INSIDE one transaction it always rolls back (it " +
      "throws a sentinel), then assumes `awcms_telegram_engagement_dispatch` to " +
      "prove what the role can see and that its forbidden writes are refused. " +
      "Nothing is ever committed: it is a behavioural probe of row policies, not " +
      "a second writer. Its attempted writes as the role (the forged consent " +
      "opt-in, health rows, domain events and deliveries) are expected to be " +
      "REFUSED, never succeed, and roll back with the rest."
  ),
  // `awcms_passkey_challenges` and `awcms_abac_policy_versions` had tooling
  // exceptions, but no module writes them (tooling is the sole owner), so
  // nothing needed forgiving (#1902). `awcms_profile_entity_links` has a module
  // writer since #1678; its readiness probe is excused above.
  ...toolingProbe(
    "scripts/lib/email-senders-verify-readiness.ts",
    [
      "awcms_email_sender_dns_evidence",
      "awcms_tenants",
      "awcms_channel_secrets",
      "awcms_channel_accounts",
      "awcms_channel_account_health"
    ],
    "`scripts/lib/email-senders-verify-readiness.ts` (used by " +
      "`security:readiness`, Issue #1479) seeds a throwaway tenant, a secret and " +
      "an ESP account, assumes `awcms_email_senders_verify` INSIDE one " +
      "transaction it ALWAYS rolls back (it throws a sentinel) and attempts the " +
      "evidence writes the role must be refused (another domain, an ESP " +
      "account), its health rows and account status moves, plus its one " +
      "legitimate upsert. Nothing is committed: a behavioural probe of a row " +
      "policy, not a second writer."
  ),
  ...toolingProbe(
    "scripts/lib/channel-accounts-access-guards.ts",
    [
      "awcms_channel_account_assignments",
      "awcms_profiles",
      "awcms_identities",
      "awcms_tenant_users",
      "awcms_tenants",
      "awcms_channel_accounts",
      "awcms_channel_secrets",
      "awcms_audit_events"
    ],
    "`scripts/lib/channel-accounts-access-guards.ts` (used by " +
      "`security:readiness`, Issue #1215 M-c) seeds one throwaway tenant, two " +
      "people, an account, a secret, an audit row and the assignments INSIDE " +
      "one transaction it ALWAYS rolls back (it throws a sentinel), then " +
      "attempts the writes the database guards must refuse (demoting the last " +
      "owner, an unowned switch to `assigned`, re-pointing an assignment) and " +
      "the ones they must allow. Nothing is ever committed: it is a " +
      "behavioural probe of triggers, not a second writer of these tables."
  ),
  ...toolingProbe(
    "scripts/lib/channel-accounts-claim-guards.ts",
    ["awcms_tenants", "awcms_channel_accounts"],
    "`scripts/lib/channel-accounts-claim-guards.ts` (used by " +
      "`security:readiness`, Issue #1215, ADR-0170, sql/416) seeds a throwaway " +
      "tenant and external-account claims INSIDE one transaction it ALWAYS " +
      "rolls back, then attempts the claim writes the unique indexes and the " +
      "claim-basis guard must refuse and the ones they must allow. Nothing is " +
      "ever committed: a behavioural probe of the claim indexes, not a second " +
      "writer of tenants or channel accounts."
  ),
  ...toolingProbe(
    "scripts/lib/social-token-probe.ts",
    [
      "awcms_tenants",
      "awcms_channel_secrets",
      "awcms_channel_provider_connections",
      "awcms_channel_accounts",
      "awcms_channel_oauth_states",
      "awcms_profiles",
      "awcms_identities",
      "awcms_tenant_users",
      "awcms_audit_events"
    ],
    "`scripts/lib/social-token-probe.ts` (used by `security:readiness`, " +
      "sql/479, ADR-0174 slice S1, Issue #1473) seeds two throwaway tenants, " +
      "one person and one unclaimed authorization of that person (sql/1110) " +
      "with canaries INSIDE one transaction it ALWAYS rolls back (it throws a " +
      "sentinel), assumes `awcms_social_token` and attempts the legitimate and " +
      "the forbidden writes (secrets, provider connections, accounts, audit " +
      "rows). Nothing is ever committed: a behavioural probe of the role's row " +
      "policies and transition trigger, not a second writer."
  ),
  ...toolingProbe(
    "scripts/lib/channel-reply-role-probe.ts",
    [
      "awcms_tenants",
      "awcms_channel_secrets",
      "awcms_channel_provider_connections",
      "awcms_channel_accounts",
      "awcms_channel_account_capabilities"
    ],
    "`scripts/lib/channel-reply-role-probe.ts` (used by `security:readiness`, " +
      "sql/1005, Issue #2333) seeds two throwaway tenants with canary tokens " +
      "INSIDE one transaction it ALWAYS rolls back, assumes " +
      "`awcms_channel_reply` and requires that exactly one token is visible. " +
      "Nothing is ever committed: a behavioural probe, not a second writer."
  ),
  ...toolingProbe(
    "scripts/lib/channel-secret-access-readiness.ts",
    ["awcms_tenants", "awcms_channel_secrets"],
    "`scripts/lib/channel-secret-access-readiness.ts` (used by " +
      "`security:readiness`, sql/1085 and sql/1086, Issue #2352) seeds two " +
      "throwaway tenants with placeholder envelopes INSIDE one transaction it " +
      "ALWAYS rolls back, assumes `awcms_app` and `awcms_channel_secret_rekey` " +
      "and attempts the writes the two guards must refuse. Nothing is ever " +
      "committed: a behavioural probe, not a second writer."
  ),
  ...toolingProbe(
    "scripts/lib/media-visibility-guards.ts",
    ["awcms_tenants", "awcms_news_media_objects"],
    "`scripts/lib/media-visibility-guards.ts` (used by `security:readiness`, " +
      "ADR-0186, Issue #1745, sql/890 and sql/892) seeds a throwaway tenant and " +
      "media objects, then attempts the visibility writes the CHECKs and the " +
      "set-once trigger must refuse, in a transaction it ALWAYS rolls back. " +
      "Nothing is ever committed: a behavioural probe of constraints, not a " +
      "second writer of media objects."
  ),
  ...toolingProbe(
    "scripts/lib/legal-hold-integrity-probe.ts",
    ["awcms_tenants", "awcms_data_lifecycle_legal_holds"],
    "`scripts/lib/legal-hold-integrity-probe.ts` (used by `security:readiness`, " +
      "Issue #1918, sql/710) seeds a throwaway tenant, assumes `awcms_app` and " +
      "attempts the legal-hold writes the privilege matrix and the state-machine " +
      "trigger must refuse (a DELETE, moving the scope or clock of an active " +
      "hold, a forged release time, reviving a released hold) and the ones they " +
      "must allow, in a transaction it ALWAYS rolls back. Nothing is ever " +
      "committed: a behavioural probe, not a second writer of legal holds or " +
      "tenants."
  ),
  ...toolingProbe(
    "scripts/lib/restore-drill.ts",
    ["awcms_booking_resources", "awcms_hr_attendance_events"],
    "`scripts/lib/restore-drill.ts` `runBehaviourProbes` (Issue #968, the " +
      "`ops:restore-drill` verification) attempts, AS `awcms_app` on a restored " +
      "database, one cross-tenant INSERT and one UPDATE that the database must " +
      "refuse. Each runs inside ONE transaction that it ALWAYS rolls back (it " +
      "throws a sentinel when the write is wrongly accepted), so nothing is ever " +
      "committed: a behavioural probe of the row policy and the append-only " +
      "grant, not a second writer of these tables."
  ),
  ...toolingProbe(
    "scripts/lib/abac-policy-version-readiness.ts",
    ["awcms_abac_policies", "awcms_tenants"],
    "`scripts/lib/abac-policy-version-readiness.ts` `probeAbacPolicyVersionBump` " +
      "(used by `security:readiness`, Issue #1482, sql/432) inserts, updates " +
      "and deletes ONE throwaway policy row of a throwaway tenant INSIDE a " +
      "transaction it ALWAYS rolls back, to prove the version trigger moves the " +
      "tenant's version on every write kind. Nothing is ever committed: a " +
      "behavioural probe of a trigger, not a second writer of ABAC policies or " +
      "tenants."
  ),
  ...toolingProbe(
    "scripts/lib/telegram-consent-state-reader-guards.ts",
    [
      "awcms_tenants",
      "awcms_telegram_engagement_contacts",
      "awcms_telegram_engagement_consents"
    ],
    "`scripts/lib/telegram-consent-state-reader-guards.ts` " +
      "`probeConsentStateBehaviour` (used by `security:readiness`, Issue #1485, " +
      "sql/972) seeds one throwaway tenant, contacts and consent-ledger rows INSIDE " +
      "a transaction it ALWAYS rolls back, then asks the consent-state reader its " +
      "questions. Nothing is ever committed: a behavioural probe of a function, " +
      "not a second writer of these tables."
  ),
  ...toolingProbe(
    "scripts/lib/crm-follow-up-scope-reader-guards.ts",
    [
      "awcms_offices",
      "awcms_business_scope_assignments",
      "awcms_role_permissions",
      "awcms_user_groups",
      "awcms_user_group_members",
      "awcms_access_policies",
      "awcms_roles",
      "awcms_crm_pipelines",
      "awcms_tenants"
    ],
    "`scripts/lib/crm-follow-up-scope-reader-guards.ts` `probeScopeReaderBehaviour` " +
      "(used by `security:readiness`, Issue #1877, sql/768) seeds one throwaway " +
      "tenant, an office tree (with a deleted, an inactive and cyclic offices), " +
      "scope assignments, roles carrying the key, a group and its members INSIDE a " +
      "transaction it ALWAYS rolls back, then asks the scope reader's definer " +
      "function its coverage questions. Nothing is ever committed: a behavioural " +
      "probe of a function, not a second writer of these tables."
  )
];

/**
 * The owners that remain accountable for `table` once the reviewed exceptions
 * are subtracted. An exception with `excusedFile` forgives only the writers in
 * that file; a module-owner one without it forgives the whole owner on that
 * table; a TOOLING one without it forgives nothing (Issue #1902).
 */
function accountableOwners(
  table: string,
  writers: readonly TableWriter[]
): string[] {
  const entries = DOCUMENTED_EXCEPTIONS.filter(
    (entry) => entry.table === table
  );

  return [
    ...new Set(
      writers
        .filter(
          (writer) =>
            !entries.some(
              (entry) =>
                entry.excusedOwner === writer.owner &&
                (entry.excusedFile === undefined
                  ? // Tooling is every script: no file, no forgiveness.
                    entry.excusedOwner !== TOOLING
                  : entry.excusedFile === writer.file)
            )
        )
        .map((writer) => writer.owner)
    )
  ];
}

export type ToolingExceptionProblem = {
  kind:
    | "no-file"
    | "not-an-exact-path"
    | "missing-file"
    | "duplicate"
    | "stale"
    | "unneeded";
  table: string;
  file: string | undefined;
  message: string;
};

/** An exact script path: no glob, no directory, no `..`, one `.ts` file. */
const EXACT_SCRIPT_PATH = /^scripts\/(?:[\w-]+\/)*[\w.-]+\.ts$/;

/**
 * Validates the tooling half of `DOCUMENTED_EXCEPTIONS` against the code as it
 * really is (Issue #1902). A tooling exception is a permission for ONE script
 * to write ONE table, so it must be:
 *
 * - named by an exact file (a glob or a directory would forgive scripts nobody
 *   reviewed, which is the per-table hole this closes);
 * - a file that exists, and that really writes that table (an entry whose
 *   writer is gone or renamed would silently excuse the NEXT script that
 *   writes the table, so it is red until removed);
 * - needed: some module owns the table. When tooling is the table's only
 *   writer it is the owner, not a second writer, and forgives nothing.
 *
 * Pure: the writes and the file-existence test are injected so a test can
 * plant a bad entry.
 */
export function findToolingExceptionProblems(
  entries: readonly DocumentedException[],
  writes: readonly { table: string; owner: string; file: string }[],
  fileExists: (path: string) => boolean
): ToolingExceptionProblem[] {
  const problems: ToolingExceptionProblem[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (entry.excusedOwner !== TOOLING) {
      continue;
    }

    const { table } = entry;
    const file = entry.excusedFile;
    const add = (kind: ToolingExceptionProblem["kind"], message: string) =>
      problems.push({ kind, table, file, message });

    if (file === undefined) {
      add("no-file", `${table}: tooling exception names no file`);
      continue;
    }

    if (!EXACT_SCRIPT_PATH.test(file) || file.split("/").includes("..")) {
      add(
        "not-an-exact-path",
        `${table}: "${file}" is not an exact scripts/**/*.ts path (no glob, no directory)`
      );
      continue;
    }

    if (seen.has(`${table}\u0000${file}`)) {
      add("duplicate", `${table}: ${file} is listed twice`);
    }

    seen.add(`${table}\u0000${file}`);

    if (!fileExists(file)) {
      add("missing-file", `${table}: ${file} does not exist`);
      continue;
    }

    if (
      !writes.some(
        (write) =>
          write.table === table &&
          write.owner === TOOLING &&
          write.file === file
      )
    ) {
      add("stale", `${table}: ${file} no longer writes this table`);
      continue;
    }

    if (
      !writes.some((write) => write.table === table && write.owner !== TOOLING)
    ) {
      add(
        "unneeded",
        `${table}: no module writes this table, so tooling is its owner and needs no exception`
      );
    }
  }

  return problems;
}

/**
 * Directory name to descriptor key, taken from the IMPORTED descriptor — the
 * same derivation `tests/module-boundary.test.ts` uses, and for the same
 * reason: four modules assign `key` from a constant and one directory
 * (`workflow-approval`) does not match its key at all, so neither a string
 * transform nor a grep resolves them.
 */
async function directoryKeyMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();

  for await (const file of new Bun.Glob("src/modules/*/module.ts").scan({
    cwd: process.cwd(),
    dot: true
  })) {
    const directory = file.split("/")[2]!;
    const exports: Record<string, unknown> = await import(
      `${process.cwd()}/${file}`
    );

    for (const value of Object.values(exports)) {
      const key = (value as { key?: unknown } | null)?.key;

      if (typeof key === "string") {
        map.set(directory, key);
        break;
      }
    }
  }

  return map;
}

/**
 * Attributes a file to the module accountable for it. Routes resolve through
 * `api.routes` (the same longest-prefix ownership `modules:routes:check`
 * enforces), so an `INSERT` in `src/pages/api/v1/auth/login.ts` counts as
 * `identity_access` rather than as a nameless second writer.
 */
export function ownerOfFile(
  file: string,
  directoryToKey: ReadonlyMap<string, string>,
  claims: readonly { prefix: string; moduleKey: string }[]
): string {
  if (file.startsWith("src/modules/")) {
    const directory = file.split("/")[2]!;

    return directoryToKey.get(directory) ?? `(unmapped: ${directory})`;
  }

  if (file.startsWith("src/pages/")) {
    return resolveOwner(routeOf(file), claims) ?? UNCLAIMED_ROUTE;
  }

  if (file.startsWith("src/lib/")) {
    return INFRASTRUCTURE;
  }

  return TOOLING;
}

/** The whole check, as a function, so a test can run it against planted input. */
export function findSharedTableWrites(
  writes: readonly { table: string; owner: string; file: string }[]
): SharedTableWrite[] {
  const byTable = new Map<string, TableWriter[]>();

  for (const write of writes) {
    const writers = byTable.get(write.table) ?? [];
    writers.push({ owner: write.owner, file: write.file });
    byTable.set(write.table, writers);
  }

  const shared: SharedTableWrite[] = [];

  for (const [table, writers] of [...byTable].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    const owners = [...new Set(writers.map((writer) => writer.owner))].sort();

    if (accountableOwners(table, writers).length > 1) {
      shared.push({ table, owners, writers });
    }
  }

  return shared;
}

export async function collectTableWrites(): Promise<
  { table: string; owner: string; file: string }[]
> {
  const directoryToKey = await directoryKeyMap();
  const { claims } = collectClaims(listModules());
  const writes: { table: string; owner: string; file: string }[] = [];
  const seen = new Set<string>();

  for (const pattern of SOURCE_GLOBS) {
    for await (const file of new Bun.Glob(pattern).scan({
      cwd: process.cwd()
    })) {
      // `_shared` is neutral ground by construction (it is where cross-module
      // contracts live), and no file in it writes a domain table today. Scoping
      // it out keeps a future shared helper from reading as a second owner of
      // every table its callers touch.
      if (file.includes("/_shared/") || seen.has(file)) {
        continue;
      }

      seen.add(file);
      const text = stripComments(await Bun.file(file).text());
      const owner = ownerOfFile(file, directoryToKey, claims);

      for (const match of text.matchAll(WRITE_PATTERN)) {
        writes.push({ table: match[1]!, owner, file });
      }
    }
  }

  return writes;
}

async function main(): Promise<void> {
  const writes = await collectTableWrites();
  const shared = findSharedTableWrites(writes);
  const tableCount = new Set(writes.map((write) => write.table)).size;
  const problems = findToolingExceptionProblems(
    DOCUMENTED_EXCEPTIONS,
    writes,
    (path) => existsSync(path)
  );

  if (problems.length > 0) {
    console.error(
      `modules:table-writes:check GAGAL — ${problems.length} pengecualian tooling tidak sah (Issue #1902: satu berkas persis per tabel, harus ada, benar-benar menulis, dan dibutuhkan):`
    );

    for (const problem of problems) {
      console.error(`  [${problem.kind}] ${problem.message}`);
    }

    process.exit(1);
  }

  if (shared.length > 0) {
    console.error(
      `modules:table-writes:check GAGAL — ${shared.length} tabel ditulis lebih dari satu pemilik (ADR-0013 §6 no shared-table write):`
    );

    for (const entry of shared) {
      console.error(`\n  ${entry.table} — ${entry.owners.join(" + ")}`);

      for (const writer of entry.writers) {
        console.error(`      ${writer.owner}: ${writer.file}`);
      }
    }

    console.error(
      "\nRoute tulisnya lewat modul pemilik tabel (lihat " +
        "`profile-identity/application/person-profile.ts` sebagai contoh), atau " +
        "tambahkan entri ber-alasan di DOCUMENTED_EXCEPTIONS (penulis tooling: satu entri per BERKAS persis per tabel)."
    );
    process.exit(1);
  }

  console.log(
    `modules:table-writes:check OK — ${tableCount} tabel dengan tulis literal, tiap tabel satu pemilik ` +
      `(${DOCUMENTED_EXCEPTIONS.length} pengecualian ber-alasan). Tulis dinamis milik engine data-lifecycle/reporting ` +
      `sengaja di luar cakupan — lihat header berkas ini.`
  );
}

if (import.meta.main) {
  await main();
}

/**
 * Re-exported for the callers that already import it from here — finding D2
 * moved the implementation to `scripts/lib/source-text.ts` and left the name
 * reachable rather than editing 21 import lines in the same change.
 */
export { stripComments };
