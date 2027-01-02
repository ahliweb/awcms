import { defineModule } from "../_shared/module-contract";
import { DATA_LIFECYCLE_PERMISSIONS } from "./domain/data-lifecycle-permissions";
import { SUBJECT_ERASURE_MAKER_CHECKER_RULE } from "./domain/subject-request-permissions";
import { PLATFORM_SECTION_DATA } from "../_shared/platform-sidebar-sections";

/**
 * `data_lifecycle` (ported from awcms-micro Issue #745, ADR-0037). `type:
 * "system"` — a System Foundation module the same layer as
 * `logging`/`sync_storage`/`visitor_analytics`: platform/governance
 * infrastructure every tenant shares the mechanism of, not a tenant-facing
 * business feature.
 *
 * This module owns exactly its OWN policy/execution-state tables (legal holds,
 * cursors, archive manifests, run history) — it never owns another module's
 * high-volume table directly (ADR-0013 §6 "no shared-table write"). The
 * high-volume table DESCRIPTORS this engine operates on are declared by each
 * OWNING module's own `module.ts` (`dataLifecycle` field,
 * `_shared/module-contract.ts`) — see `logging`/`visitor_analytics` for the two
 * "delegated" adopters this port re-wires, and this module's own `dataLifecycle`
 * entry below for the one "generic"-execution descriptor the engine dogfoods
 * end-to-end (its own run-history table).
 */
export const dataLifecycleModule = defineModule({
  key: "data_lifecycle",
  name: "Data Lifecycle",
  version: "0.1.0",
  status: "active",
  description:
    "Module-contributed high-volume table registry and safe lifecycle engine: retention/partition/archive/legal-hold/purge descriptors declared by owning modules, dry-run planning, bounded archive/purge on the shared worker runner, a provider-neutral archive port, and legal holds that override ordinary retention/purge (ported from awcms-micro Issue #745, ADR-0037). Provides the LegalHoldGuardPort (_shared/ports/legal-hold-guard-port.ts) that logging and visitor_analytics consume at their purge composition roots so an active legal hold blocks their purge; real archive/purge is never exposed over HTTP (job only).",
  dependencies: ["tenant_admin", "identity_access", "logging"],
  // Issue #2405: the notices about an automatic erasure. Optional: with e-mail off the
  // person counts as somebody who cannot be told, and the erasure is on time.
  capabilities: {
    // Issue #2403: `_shared/ports/processing-restriction-port.ts`.
    provides: ["processing_restriction"],
    consumes: [
      // The subject export asks whether the caller may see the person's commission.
      { capability: "commission_subject_scope", providedBy: "hr_commission" },
      {
        capability: "erasure_notice_mail",
        providedBy: "email",
        optional: true
      }
    ]
  },
  type: "system",
  clientAssetAllowance: {
    appBytes: 1_600,
    reason:
      "The subject export result says how many rows hold a value back until a reviewer releases it (#2407), and the script of the restriction forms on /admin/subject-requests (#2403)."
  },
  api: {
    openApiPath: "openapi/modules/data-lifecycle.openapi.yaml",
    basePath: "/api/v1/data-lifecycle"
  },
  // `/admin/data-lifecycle` — the registry, the legal-hold ledger (place and
  // release), the on-demand dry-run planner, and run history. Gated on
  // `registry.read`, the permission the page's primary panel needs; a viewer
  // holding only `legal_hold.read` or `runs.read` reaches the page directly and
  // gets the panels they are entitled to. Hiding a link is not a security
  // control — the page and every endpoint it calls guard themselves.
  //
  // Note that the page deliberately gates `legal_hold.create` and
  // `.release` SEPARATELY: `sodRules` below makes holding both a `critical`
  // maker/checker conflict, so no ordinary operator has the pair.
  navigation: [
    {
      labelKey: "admin.layout.nav_data_lifecycle",
      path: "/admin/data-lifecycle",
      sectionLabelKey: PLATFORM_SECTION_DATA,
      sectionScope: "shared",
      order: 72,
      requiredPermission: "data_lifecycle.registry.read"
    },
    // Its own entry rather than a panel on `/admin/data-lifecycle`, and gated on
    // its own key: retention policy and answering a named person's legal request
    // are different jobs done by different people, and an operator who tunes
    // purge windows has no business holding the export authority.
    {
      labelKey: "admin.layout.nav_subject_requests_platform",
      path: "/admin/subject-requests",
      sectionLabelKey: PLATFORM_SECTION_DATA,
      sectionScope: "shared",
      order: 73,
      requiredPermission: "data_lifecycle.subject_request.read"
    }
  ],
  permissions: [
    {
      activityCode: "registry",
      action: "read",
      description:
        "Read the high-volume table lifecycle registry (code-declared metadata only, never row contents)"
    },
    {
      activityCode: "legal_hold",
      action: "read",
      description: "Read legal hold records"
    },
    {
      activityCode: "legal_hold",
      action: "create",
      description: "Create a legal hold"
    },
    {
      activityCode: "legal_hold",
      action: "release",
      description: "Release (end) an active legal hold"
    },
    {
      activityCode: "plan",
      action: "analyze",
      description: "Trigger an on-demand, read-only dry-run lifecycle plan"
    },
    {
      activityCode: "runs",
      action: "read",
      description: "Read lifecycle run history (aggregated counts only)"
    },
    // ADR-0094 gelombang 2 (#557). Four keys, and every split is load-bearing —
    // see `domain/subject-request-permissions.ts` for why read, export, and the
    // two halves of erasure are not fewer.
    {
      activityCode: "subject_request",
      action: "read",
      description: "Read the subject-request log and the pending-erasure inbox"
    },
    {
      activityCode: "subject_request",
      action: "export",
      description:
        "Export everything this tenant holds about a data subject (a DISCLOSURE)"
    },
    {
      activityCode: "subject_erasure",
      action: "create",
      description:
        "Request erasure of a data subject (maker half — never executes it)"
    },
    {
      activityCode: "subject_erasure",
      action: "approve",
      description:
        "Approve and execute a pending erasure request (checker half)"
    },
    // Issue #2403, ADR-0203: `domain/processing-restriction-permissions.ts`.
    {
      activityCode: "processing_restriction",
      action: "read",
      description:
        "Read the requests to restrict the processing of a person's data, with their reasons"
    },
    {
      activityCode: "processing_restriction",
      action: "create",
      description:
        "Record a request to restrict the processing of a person's data"
    },
    {
      activityCode: "processing_restriction",
      action: "approve",
      description:
        "Apply, refuse or close a request to restrict processing, and record that the person was told"
    },
    {
      activityCode: "processing_restriction",
      action: "release",
      description: "Lift a restriction of processing"
    }
  ],
  jobs: [
    {
      command: "bun run data-lifecycle:archive-purge",
      schedule: {
        mode: "cron",
        expression: "30 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Archive (where applicable) and purge rows past retention for every registered generic-execution descriptor; record a dry-run backlog snapshot for every delegated (existing-adopter) descriptor.",
      recommendedSchedule: "Daily via cron/systemd timer.",
      environmentNotes:
        "Database plus local filesystem operation by default (local/offline archive adapter) — no external network dependency unless a future external object-storage adapter is configured.",
      safeInOfflineLan: true
    },
    {
      command: "bun run data-lifecycle:retention-anonymization:propose",
      schedule: {
        mode: "cron",
        expression: "45 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Opens a pending_approval erasure request (origin retention_sweep, scope account_class) for each account inactive for more than 90 days, the 'Identitas & akun' class of epic #1397 (Issue #1834). ERASES NOTHING: a human checker decides each request through the ordinary ADR-0094 decide endpoint, which re-checks that the account is still due.",
      recommendedSchedule:
        "Daily via cron/systemd timer, after the archive-purge pass. Run with --dry-run first to see how many accounts are due per tenant.",
      environmentNotes:
        "Database-only operation, no external network dependency. The work happens inside awcms_propose_retention_anonymizations (sql/881), a narrow SECURITY DEFINER function: awcms_worker holds EXECUTE on it, no UPDATE on awcms_tenant_users, awcms_identities or awcms_profiles and no INSERT on awcms_subject_requests, so the job cannot anonymise, reactivate or edit anybody and cannot read the deactivation clock; it can only open pending requests for accounts that are due. Safe to run alongside request traffic (bounded per-tenant passes, maintenance work class).",
      safeInOfflineLan: true
    },
    {
      command: "bun run data-lifecycle:erasure-notices:queue",
      schedule: {
        mode: "cron",
        expression: "15 3 * * *",
        backlog: "review-before-first-run",
        backlogNote:
          "The first run writes to everybody whose deleted profile is older than 83 days, at once. Read `--dry-run` first, and enable this line together with data-lifecycle:retained-profile-anonymization:run (or up to 7 days before it): a notice about an erasure that never runs is wrong."
      },
      purpose:
        "Tells people by e-mail, from 7 days before the date, that the profile an organization deleted will be erased (Issue #2405). Records who cannot be told. Erases nothing.",
      recommendedSchedule:
        "Daily via cron/systemd timer, before data-lifecycle:retained-profile-anonymization:run.",
      environmentNotes:
        "Database-only operation; email:dispatch sends the mail. With EMAIL_ENABLED=true it needs EMAIL_RECIPIENT_HASH_KEYS and stops without it. Three SECURITY DEFINER functions of sql/1190 (owner awcms_erasure_notifier, NOLOGIN) list the people, queue the mail, and after the erasure cancel what still waits and remove the address from the rest: awcms_worker has EXECUTE and cannot write a notice or such a mail itself.",
      safeInOfflineLan: true
    },
    {
      command: "bun run data-lifecycle:account-erasure-notices:queue",
      schedule: {
        mode: "cron",
        expression: "35 3 * * *",
        backlog: "active-with-backlog",
        backlogNote:
          "The first run e-mails the holder of every account that has been inactive for 83 days or more, in passes of 100 and at most 5,000 per tenant; a later run takes the rest. E-mail cannot be recalled. Read `--dry-run` per production tenant before you install this line (it counts at most 1,000 per tenant and says so). Owner decision of 2026-12-29: the job ships switched on."
      },
      purpose:
        "Tells people by e-mail, from 7 days before the date, that the data of their inactive account will be erased (Issue #2405). Records who cannot be told. Erases nothing: a person approves each erasure, at the earliest 72 hours after the notice.",
      recommendedSchedule:
        "Daily via cron/systemd timer, with data-lifecycle:retention-anonymization:propose.",
      environmentNotes:
        "Database-only operation; email:dispatch sends the mail. With EMAIL_ENABLED=true it needs EMAIL_RECIPIENT_HASH_KEYS and stops without it. SECURITY DEFINER functions of sql/1192 (owner awcms_account_erasure_notifier, NOLOGIN) list the people, queue the mail, and after the erasure cancel what still waits and remove the address from the rest: awcms_worker has EXECUTE and cannot write a notice or such a mail itself.",
      safeInOfflineLan: true
    },
    {
      command: "bun run data-lifecycle:retained-profile-anonymization:run",
      schedule: {
        mode: "cron",
        expression: "50 3 * * *",
        backlog: "review-before-first-run",
        backlogNote:
          "The clock is deleted_at, a fact a person set long ago, so a profile or identifier soft-deleted more than 90 days before the release is due on the first pass and is overwritten irreversibly. Owner decision of 2026-12-08 (ADR-0188): the operator reviews `--dry-run` per production tenant first, then enables the crontab line. Since Issue #2405 somebody with an address is told on that first pass and erased 72 hours later; somebody without one is still erased at once."
      },
      purpose:
        "Anonymises, 90 days after a soft delete, the names of a profile and the five value columns of an identifier that no account owns (class 'Identitas & akun', Issue #1843, epic #1397). AUTONOMOUS by the owner's decision of 7 December 2026: the permissioned, audited soft delete is the human act and there is no checker. A profile an account refers to is never touched (the account's approved erasure of ADR-0184 covers it), and a legal hold reaching the profile_identity class pauses the whole run. Each person with an address is told at least 72 hours before and once after (Issue #2405); the database refuses an erasure without it. The same transaction cancels a notice before that still waits and removes the address from the mails that are done.",
      recommendedSchedule:
        "Daily via cron/systemd timer, after the account-proposal pass. Run with --dry-run first to see how many rows are due per tenant.",
      environmentNotes:
        "Database-only operation, no external network dependency; the notices go into the e-mail queue. With EMAIL_ENABLED=true it needs EMAIL_RECIPIENT_HASH_KEYS and stops without it. The work happens inside awcms_anonymize_retained_profiles (sql/940), a narrow SECURITY DEFINER function owned by the NOLOGIN role awcms_profile_anonymizer: awcms_worker holds EXECUTE on it and no table privilege, and the owner role is floored by RESTRICTIVE policies (rows soft-deleted for 90 days only, the erasure sentinel as the only value it can write, no UPDATE on deleted_at). Safe to run alongside request traffic (bounded per-tenant passes, maintenance work class).",
      safeInOfflineLan: true
    }
  ],
  /**
   * ADR-0094 wave 2 (Issue #557) — this module's OWN tables, held to the rule
   * it enforces for everybody else.
   *
   * A legal hold is the one place where erasure and retention argue directly,
   * and the answer is written down here rather than left to the executor: the
   * hold outlives the person who requested it, because a hold that vanished
   * when its requester left would silently release the evidence it exists to
   * keep.
   */
  subjectData: [
    {
      key: "data_lifecycle.legal_holds",
      tableName: "awcms_data_lifecycle_legal_holds",
      ownerModuleKey: "data_lifecycle",
      subjectColumns: [
        { column: "requested_by", references: "tenant_user", kind: "actor" },
        { column: "approved_by", references: "tenant_user", kind: "actor" },
        { column: "released_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      // NOT `severed_with_subject_row`, and the difference is deliberate: this
      // is the maker/checker record for a control that overrides retention, so
      // all three stamps are evidence in their own right. Severance leaves them
      // unresolvable, which is correct — but the reason they are kept is the
      // obligation, not the mechanism.
      erasure: "retain_under_obligation",
      rationale:
        "ADR-0037 — who requested, approved and released each legal hold. Retained under the obligation the hold itself represents: these three stamps are the maker/checker evidence that a retention override was authorised, and a hold whose provenance could be erased would be no hold at all.",
      redactedColumns: ["authority_metadata"]
    },
    {
      key: "data_lifecycle.archive_manifests",
      tableName: "awcms_data_lifecycle_archive_manifests",
      ownerModuleKey: "data_lifecycle",
      subjectColumns: [{ column: "created_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Checksums and locations of archived batches. The artifact is another table's rows under their own descriptor; the person here is whoever ran the archive."
    },
    {
      key: "data_lifecycle.runs",
      tableName: "awcms_data_lifecycle_runs",
      ownerModuleKey: "data_lifecycle",
      subjectColumns: [{ column: "triggered_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Aggregated counts per lifecycle run — eligible, archived, purged — and who triggered it. The counts are about tables, not people."
    },
    {
      key: "data_lifecycle.subject_requests",
      tableName: "awcms_subject_requests",
      ownerModuleKey: "data_lifecycle",
      // Three ways to appear, and the reason all three are named is the point
      // of the table: it records what was done ABOUT a person, BY a person,
      // and decided BY somebody else again.
      subjectColumns: [
        {
          column: "subject_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        { column: "requested_by", references: "tenant_user", kind: "actor" },
        { column: "decided_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      // The one answer that would be self-defeating any other way: this table
      // is the evidence that a subject request was made, by whom, approved by
      // whom, and what it wrote. An erasure that took its own record with it
      // would destroy the proof that the erasure happened — ADR-0094 Decision
      // 2's argument, applied to the feature itself.
      erasure: "retain_under_obligation",
      rationale:
        "Every export and erasure this tenant performed, including the ones about this person and the ones they requested or decided. Exported because a subject is entitled to know that their data was disclosed and on what ground; retained under obligation because it is the accountability record for an irreversible act, and the row proving an erasure occurred must outlive the erasure."
    },
    {
      key: "data_lifecycle.executed_erasures",
      tableName: "awcms_executed_erasures",
      ownerModuleKey: "data_lifecycle",
      subjectColumns: [
        {
          column: "subject_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        }
      ],
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "What was erased, finally revoked, changed (a password or second factor) or stopped (an opt-out, a removal, a suppression or a processing restriction) and when: a record id and kind, the tenant user a data subject request was about, and for an erased WhatsApp recipient or a suppressed recipient the keyed hashes of the number or address. Only the request entries are reachable through this column: the other entries name a row, a principal or a profile by id. It is what an operator repeats after restoring a backup, so erasing it would let erased data, revoked access, an old password, mail to somebody who said stop or restricted processing come back."
    },
    {
      key: "data_lifecycle.processing_restrictions",
      tableName: "awcms_processing_restrictions",
      ownerModuleKey: "data_lifecycle",
      subjectColumns: [
        { column: "profile_id", references: "profile", kind: "subject" },
        { column: "recorded_by", references: "tenant_user", kind: "actor" },
        { column: "decided_by", references: "tenant_user", kind: "actor" },
        { column: "informed_by", references: "tenant_user", kind: "actor" },
        { column: "lifted_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "ADR-0203: every request to restrict the processing of this person's data, with the answer, its reason and the times. Exported, because it is about them. Kept after an erasure: it proves that the request was answered in time, and a restriction does not end because the person is erased."
    },
    {
      key: "data_lifecycle.erasure_notices",
      tableName: "awcms_data_lifecycle_erasure_notices",
      ownerModuleKey: "data_lifecycle",
      subjectColumns: [
        {
          column: "tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        }
      ],
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "Whether a person was told before and after the erasure of their account or of their deleted profile (Issue #2405): an id, outcomes and times. A profile without an account has no tenant_user_id, so no subject request reaches its row. The row proves the notice, so it outlives the erasure."
    },
    {
      key: "data_lifecycle.cursors",
      tableName: "awcms_data_lifecycle_cursors",
      ownerModuleKey: "data_lifecycle",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "How far the purge engine has walked each descriptor. A resume point with no author column; resetting one would re-scan or skip a retention window."
    }
  ],
  // Issue #1696 (epic #1397, owner decision of 6 Dec 2026, class "Bukti tata
  // kelola"): the legal-hold register is governance evidence and is NOT purged
  // by age, and says why.
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_data_lifecycle_cursors",
        reason:
          "sql/055: unique on (tenant_id, descriptor_key, phase), where phase is archive or purge and the key comes from the descriptor registry in code. Each job pass upserts the same row. Grows only with tenants times descriptors; the row of a removed descriptor stays."
      },
      {
        table: "awcms_data_lifecycle_legal_holds",
        reason:
          "Issue #1696, class 'Bukti tata kelola' (owner decision 2026-12-06): governance evidence, retained as audit evidence with NO age-based purge, and no code deletes a row. A row is one HUMAN-AUTHORED hold, created only through createLegalHold by a holder of `legal_hold.create` (a descriptor key or the whole tenant, the authority reference, the reason) and ended only by releaseLegalHold, which flips status to released and stamps released_by, released_at and release_reason while the row stays. Growth follows administrator actions on a legal or regulatory matter, never traffic or a job, and has NO time ceiling by decision, deliberately. Basis: a hold is the record that a retention rule was suspended and on whose authority; deleting it by age could erase the evidence that data was kept (or purged) lawfully, and an age-based `generic` descriptor would also delete a still-active hold. The three actor stamps (requested_by, approved_by, released_by) are retained under the obligation the hold represents (the subjectData entry, ADR-0037, retain_under_obligation). OPEN, recorded not decided: scope_description and reason are free text an operator writes and may name the data subject; their PII status is `unknown` in the inventory and is HELD until sampling, as the owner decided for every unknown column, so no column decision is taken here. If volume ever proves the no-ceiling choice wrong, the fix is a reviewed retention descriptor for RELEASED holds only, never an age cut on active ones."
      },
      {
        table: "awcms_processing_restrictions",
        reason:
          "ADR-0203 (Issue #2403): one row per request of a person to restrict the processing of their data, recorded by hand and never by traffic or a job. No code and no role of the application deletes one. A purge by age could end a restriction that is still in force, because it has no end date, and would remove the proof that a request was answered in time."
      }
    ]
  },
  dataLifecycle: [
    // Issue #2404: the ledger the erasure list is exported from.
    {
      key: "data_lifecycle.executed_erasures",
      tableName: "awcms_executed_erasures",
      ownerModuleKey: "data_lifecycle",
      scope: "tenant",
      cursorColumn: "executed_at",
      retentionClass: "audit_security",
      // Far longer than a backup is kept (14 days by default): an entry has to
      // outlive every backup from before it, which still holds what was erased
      // or not yet stopped.
      retentionMinDays: 400,
      retentionMaxDays: 1095,
      defaultRetentionDays: 400,
      partition: {
        eligible: false,
        rationale:
          "One short row per executed erasure, final revocation, change of a password or second factor, opt-out, removal, suppression or processing restriction."
      },
      archive: {
        archivable: false,
        rationale:
          "The exported erasure list beside the backups is the copy that matters; the subject request and the audit log are the accountability record."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "An entry holds ids, keyed hashes, a kind and a time. It is kept 400 days by default, a tenant may set up to 1095, and a legal hold keeps it longer. Past that no backup from before it should be left."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "executed_at"],
          purpose:
            "awcms_executed_erasures_tenant_executed_idx (sql/1180) - the purge cursor path."
        }
      ],
      batchLimit: 1000,
      backupRestoreNotes:
        "A restore takes this table back to the time of the backup. The list to repeat is the one exported beside the backups, or from the live database before it is overwritten.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        reason:
          "The cursor is the time of the erasure, revocation, change or stop, so an old entry is over. It is needed only while a backup from before that time exists."
      }
    },
    // Issue #2405: the proof that people were told.
    {
      key: "data_lifecycle.erasure_notices",
      tableName: "awcms_data_lifecycle_erasure_notices",
      ownerModuleKey: "data_lifecycle",
      scope: "tenant",
      cursorColumn: "created_at",
      // As long as the request ledger: both show that an erasure was done properly.
      retentionClass: "audit_security",
      retentionMinDays: 730,
      retentionMaxDays: 3650,
      defaultRetentionDays: 2555,
      partition: {
        eligible: false,
        rationale:
          "One short row per deleted profile and per deactivation of an account."
      },
      archive: {
        archivable: false,
        rationale:
          "The audit event of each run keeps the counts. A row names the id of a profile or of an account, and that is erased by then."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Ids, outcomes and times. After the retention the notice has nothing left to prove."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_data_lifecycle_erasure_notices_created_idx (sql/1190) - the purge cursor path."
        }
      ],
      batchLimit: 1000,
      backupRestoreNotes:
        "A restore takes the notices back together with the profiles. Somebody told after the backup is told again, and the erasure waits its 72 hours again.",
      executionMode: "generic",
      // A notice names a profile or an account (sql/1192), never both. The
      // first group joins the table to itself to read `profile_id`.
      purgeableRows: {
        rows: "only",
        anyOf: [
          [
            { column: "tenant_user_id", isNull: true },
            {
              personVia: "awcms_data_lifecycle_erasure_notices",
              match: { id: "id" }
            }
          ],
          [
            {
              personVia: "awcms_tenant_users",
              match: { id: "tenant_user_id" }
            }
          ]
        ],
        reason:
          "Whatever the outcome: a row whose erasure never came (a restored profile, a long legal hold) is no reason to keep it. A row of a person whose processing is restricted stays (ADR-0203)."
      }
    },
    {
      key: "data_lifecycle.subject_requests",
      tableName: "awcms_subject_requests",
      ownerModuleKey: "data_lifecycle",
      scope: "tenant",
      cursorColumn: "created_at",
      // Not `operational_queue` like this module's other tables. A subject
      // request is the accountability record for a disclosure or an
      // irreversible erasure, which is the same evidentiary role
      // `awcms_audit_events` plays — and its floor is set accordingly.
      retentionClass: "audit_security",
      // The floor is high ON PURPOSE. A supervisory authority asking "show me
      // every erasure you performed" two years later must not be told the
      // record aged out; and the shortest retention an operator can configure
      // is the one an operator under pressure will configure.
      retentionMinDays: 730,
      retentionMaxDays: 3650,
      defaultRetentionDays: 2555,
      partition: {
        eligible: false,
        rationale:
          "One row per subject request — a volume measured in tens per tenant per year, orders of magnitude below the audit/analytics tables partitioning exists for."
      },
      archive: {
        archivable: true,
        format: "jsonl",
        port: "local_offline",
        rationale:
          "Unlike this module's run history, these rows ARE a business record: they evidence that a data-protection obligation was discharged, by whom, and on what stated ground. Archiving them before purge is exactly the ISO 27001 evidence case the archive port exists for.",
        // A mark per row (Issue #2463): the record of a restricted person, or an
        // undecided one, is skipped by itself and holds nothing else back.
        archivedColumn: "archived_at"
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "There is nothing to anonymize: the row's identifying columns are tenant-user FKs whose targets are themselves anonymised by any erasure that touches them, so the row is already pseudonymous long before its retention expires. Past that horizon the record has served its accountability purpose and keeping it is the privacy harm."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_subject_requests_tenant_created_idx (sql/125) — the engine's own cursor path (WHERE tenant_id = ? AND created_at < ?), added by this table's migration for it rather than reused from a lookup index that happens to fit."
        }
      ],
      batchLimit: 1000,
      backupRestoreNotes:
        "Restoring this table without the tables an erasure wrote to would produce a ledger claiming erasures that the restored data contradicts. Restore it together with the identity/profile tables, or accept that its rows describe a state the database is no longer in.",
      executionMode: "generic",
      purgeableRows: {
        rows: "only",
        anyOf: [
          [
            { column: "status", in: ["disclosed"] },
            {
              personVia: "awcms_tenant_users",
              match: { id: "subject_tenant_user_id" }
            }
          ],
          [
            { column: "status", in: ["rejected", "completed"] },
            { column: "decided_at", before: "cutoff" },
            {
              personVia: "awcms_tenant_users",
              match: { id: "subject_tenant_user_id" }
            }
          ]
        ],
        reason:
          "A request that still waits for a decision stays. The days of a decided one count from the decision. A record about a person whose processing is restricted stays (ADR-0203), unless an erasure of that account has completed. Each row is archived and purged by its own mark, so a row that stays holds back no other."
      }
    },
    {
      key: "data_lifecycle.data_lifecycle_runs",
      tableName: "awcms_data_lifecycle_runs",
      ownerModuleKey: "data_lifecycle",
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      retentionMinDays: 30,
      retentionMaxDays: 1825,
      defaultRetentionDays: 180,
      partition: {
        eligible: false,
        rationale:
          "Expected row volume is one row per (tenant, descriptor, invocation) — orders of magnitude smaller than the tables this module purges on behalf of others; native PostgreSQL partitioning is not justified until real volume evidence says otherwise (automate only where PostgreSQL safety can be proven)."
      },
      archive: {
        archivable: true,
        format: "jsonl",
        port: "local_offline",
        rationale:
          "Run history is retention/purge EVIDENCE itself (ISO/IEC 27001/22301 audit trail of what was purged and when) — archiving before physical delete preserves that evidence beyond the live retention window, at negligible cost given the table's low expected volume."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "No PII beyond opaque UUIDs already scoped by RLS plus aggregate counts — anonymization has nothing further to remove; hard delete after archive is sufficient."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "descriptor_key", "created_at"],
          purpose: "Per-descriptor run history lookup, newest first."
        },
        {
          columns: ["tenant_id", "run_type", "created_at"],
          purpose: "Filter run history by type (dry_run/archive/purge)."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; archived rows additionally have a standalone JSONL artifact restorable independently of a full database restore.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        stateColumns: ["status", "finished_at"],
        reason: "A row is written when a run is over, so every row is history."
      }
    }
  ],
  // Ported from awcms-micro Issue #746 (SoD): `legal_hold.create`/`.release`
  // (this module's OWN pre-existing permission pair, deliberately separate — see
  // `data-lifecycle-permissions.ts`'s header) is a genuine maker/checker
  // conflict, not contrived. `identity_access.business_scope_exceptions.approve`
  // exists in this base (sql/030), so the exception policy is portable as-is.
  sodRules: [
    {
      ruleKey: "data_lifecycle.legal_hold_maker_checker",
      ownerModuleKey: "data_lifecycle",
      description:
        "A subject who can CREATE a legal hold must not also be able to RELEASE one — maker/checker over data-protection holds. Global-within-tenant: holding both permissions anywhere in the tenant is itself the conflict (a legal hold has no per-scope narrowing today).",
      conflictingPermissionKeys: [
        "data_lifecycle.legal_hold.create",
        "data_lifecycle.legal_hold.release"
      ],
      scopeApplicability: "global_within_tenant",
      severity: "critical",
      exceptionPolicy: {
        allowed: true,
        requiresApprovalPermission:
          "identity_access.business_scope_exceptions.approve",
        maxDurationDays: 14
      }
    },
    {
      ruleKey: SUBJECT_ERASURE_MAKER_CHECKER_RULE,
      ownerModuleKey: "data_lifecycle",
      description:
        "ADR-0094 Decision 3 — a subject who can REQUEST an erasure must not also be able to APPROVE one. Erasure is irreversible and the request names a person by id, so one operator holding both halves can erase anybody in the tenant with no second pair of eyes. Global-within-tenant: holding both anywhere in the tenant is the conflict, because a request carries no scope to narrow.",
      conflictingPermissionKeys: [
        "data_lifecycle.subject_erasure.create",
        "data_lifecycle.subject_erasure.approve"
      ],
      scopeApplicability: "global_within_tenant",
      severity: "critical",
      exceptionPolicy: {
        // NOT `allowed: false`, even though that reads stricter. A rule that
        // forbids exceptions has no pending row for a checker to see, so the
        // only way past it in a real incident is an out-of-band grant change
        // nobody reviews. An exception is time-boxed, attributable, and lands
        // in the #545 inbox — seven days rather than the legal hold's fourteen,
        // because this one hands somebody the ability to erase unilaterally.
        allowed: true,
        requiresApprovalPermission:
          "identity_access.business_scope_exceptions.approve",
        maxDurationDays: 7
      }
    }
  ]
});

export { DATA_LIFECYCLE_PERMISSIONS };
