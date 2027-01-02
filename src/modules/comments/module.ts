import { defineModule } from "../_shared/module-contract";
import { PUBLIC_FORM_NAMES } from "../_shared/public-form-names";
import {
  COMMENTS_MODERATION_ACTIVITY_CODE,
  COMMENTS_MODULE_KEY,
  COMMENTS_SETTINGS_ACTIVITY_CODE
} from "./domain/comments-permissions";
import {
  REPORT_ANONYMIZE_AFTER_DAYS,
  REPORT_DELETE_AFTER_DAYS
} from "./domain/report-retention-windows";
import {
  COMMENT_APPROVED_EVENT_TYPE,
  COMMENT_SUBMITTED_EVENT_TYPE,
  REPLY_CREATED_EVENT_TYPE
} from "./domain/comment-events";
import { SUBSCRIPTION_PAGE_PATH } from "./domain/subscription-link";

/** data_lifecycle registry keys for `comments`'s purgeable/held tables. */
export const COMMENTS_ABUSE_EVENTS_LIFECYCLE_KEY = "comments.abuse_events";
export const COMMENTS_REPLY_SUBSCRIPTIONS_LIFECYCLE_KEY =
  "comments.reply_subscriptions";
export const COMMENTS_CONTENT_LIFECYCLE_KEY = "comments.comments";
/** Issue #1933: the abuse-report ledger (`awcms_comments_reports`, sql/985). */
export const COMMENTS_REPORTS_LIFECYCLE_KEY = "comments.reports";

/**
 * `comments` — admitted by ADR-0041, ported from awcms-micro Issue #271 as a
 * Gelombang-1 row of `docs/awcms/absorb-awcms-micro-roadmap.md`. Admission and
 * the first runtime code land together, taking the base registry 20 → 21.
 *
 * ## What this module OWNS
 *
 * A tenant-scoped, MODERATION-FIRST commenting system over PUBLISHED, PUBLIC
 * commentable resources — threads (`awcms_comments_threads`), comments
 * (`awcms_comments_comments`, `sql/066`, RLS FORCE'd, bounded reply depth,
 * privacy-minimized author fields), append-only moderation history + abuse
 * reports, per-tenant settings, minimized anti-abuse telemetry, and minimized,
 * encrypted reply-notify subscriptions. It serves the PUBLIC submit/list/reply/
 * edit/report/delete-request API and the ABAC-guarded, audited admin moderation
 * API under `/api/v1/comments/*`.
 *
 * ## Direction of the arrow (ADR-0041 §2) — depends on nothing but Core
 *
 * `comments` is the CONSUMER/aggregator: content modules PROVIDE reviewed,
 * pure-data `CommentableResourceDescriptor`s via
 * `ModuleDescriptor.commentableResources` (declarative table/column mapping +
 * publication filter — never an executable extractor), which this module's
 * generic engine reads through `listModules()`. It does NOT declare a
 * `commentable_resource` capability `provides` (that would trip
 * `capability_provider_conflict`) — the descriptor-list riding `listModules()` is
 * the multi-provider, derived-safe seam (`site_search`/`reporting` precedent). No
 * existing module depends on `comments`, and its lifecycle `dependencies` are ONLY
 * the two Core modules, so the DAG is a clean inward leaf.
 *
 * ## Email is CONSUMED through ports, not a hard dependency (ADR-0041 §4)
 *
 * The public subscribe route queues the confirmation mail of a reply
 * subscription through `direct_address_mail` (Issue #2592).
 *
 * Reply notifications are published as domain events (`domain_event_runtime`
 * outbox, same-commit, ADR-0006); an email dispatcher (documented follow-up
 * consumer) resolves the ENCRYPTED, minimized recipient at send time, OUTSIDE any
 * DB transaction. Recipient addresses are NEVER carried in an event/response/log.
 *
 * ## Security spine (ADR-0041 threat model)
 *
 * Publication-state is enforced at the resource→thread boundary (a comment is
 * only ever accepted/shown against a PUBLISHED, PUBLIC resource); every query is
 * tenant + resource scoped (RLS FORCE + explicit predicates); comment bodies are
 * stored as raw plain text and HTML-escaped on render (no stored HTML → no stored
 * XSS), with only safe http(s) autolinks (`rel="nofollow ugc noopener
 * noreferrer"`); the public list returns approved-only rows with NO moderation
 * metadata; anti-abuse (honeypot, timing floor, blocked terms, duplicate
 * fingerprint, per-IP rate limits; Turnstile is a stored setting, not yet
 * enforced) runs server-side; author contact data is minimized (sha256 hash + mask, never raw).
 */
export const commentsModule = defineModule({
  key: COMMENTS_MODULE_KEY,
  name: "Comments",
  version: "0.1.0",
  status: "active",
  description:
    "Tenant-scoped, MODERATION-FIRST commenting over PUBLISHED, PUBLIC commentable resources (ADR-0041, ported from awcms-micro Issue #271). Owns threads, bounded-depth comments (sql/066 — RLS FORCE'd, privacy-minimized author fields: masked email only (no address hash, ADR-0179), hashed ip/ua, never raw), append-only moderation history + abuse reports, per-tenant settings, minimized anti-abuse telemetry, and minimized/encrypted double-opt-in reply-notify subscriptions (de-duplicated by a keyed HMAC, never an unkeyed hash; ADR-0179). It is the CONSUMER/aggregator of reviewed, pure-data `CommentableResourceDescriptor`s that content modules declare via `ModuleDescriptor.commentableResources` (declarative table/column mapping + declarative publication filter — never an executable extractor or tenant SQL); the generic engine reads them through `listModules()`, so any content module's resources can accept comments without this module knowing any specific one and without a content module depending on `comments`. A comment is only ever accepted or shown against a resource that satisfies its source's declarative publicationFilter, so a draft/private/deleted/scheduled resource never receives or exposes comments. Comment bodies are stored as raw plain text and HTML-escaped on render (no stored HTML → no stored XSS), permitting only safe http(s) autolinks with rel=\"nofollow ugc noopener noreferrer\". The public list returns approved-only rows and NEVER moderation metadata (reason codes/actor/hashes). Anti-abuse is server-side: honeypot, submit-timing floor, per-comment link/length bounds, configurable blocked terms, duplicate fingerprinting, and per-IP rate limits. `turnstileEnabled` is PERSISTED as a tenant setting but NOT yet enforced on the submit path — wiring it is a documented follow-up, and the verification call must run OUTSIDE any DB transaction when it lands (ADR-0006). The admin moderation API (queue, approve/reject/spam, archive/restore/delete, bulk, settings) is ABAC-guarded, audited with reason codes, idempotency-keyed on high-risk mutations, and observable. A reply subscription is double opt-in (Issue #2592): a confirmation mail in the `email` queue carries a link that confirms it and a link that ends it, and an ended one gets no mail again. Reply events go through the domain-event outbox with address-free payloads; no sender of reply notifications exists yet. Soft delete + append-only history + a legal-hold-aware retention/anonymization sweep (`bun run comments:retention`) keep content coherent and privacy-minimized. The commenting surface is never an authorization source for the underlying resource.",
  // Issue #1353: the public submit route sits behind the challenge seam.
  publicFormChallengeForms: [
    { formName: PUBLIC_FORM_NAMES.commentSubmit, routes: ["/api/v1/comments"] }
  ],
  // Three of these were imported without being declared until 2026-07-26
  // (`tests/module-boundary.test.ts` now catches that class):
  //   `domain_event_runtime` — reply notifications go through the outbox
  //     (`application/reply-notifications.ts`), so the runtime must be present.
  //   `module_management`    — the public route gates on `fetchTenantModuleEntry`
  //     to confirm this module is enabled for the tenant before serving.
  //   `profile_identity`     — `application/comment-service.ts` resolves the
  //     commenter's profile.
  // None introduces a cycle: all three depend only on `tenant_admin`/
  // `identity_access`/`logging` and none references `comments`.
  dependencies: [
    "tenant_admin",
    "identity_access",
    "module_management",
    "profile_identity",
    "domain_event_runtime"
  ],
  // Issue #2592: the confirmation mail of a reply subscription. Optional: with
  // `email` off nothing is queued and no subscription is stored.
  capabilities: {
    consumes: [
      {
        capability: "direct_address_mail",
        providedBy: "email",
        optional: true
      }
    ]
  },
  clientAssetAllowance: {
    appBytes: 1_500,
    reason:
      "The script of the public /comment-subscription page: one button that confirms or ends a reply subscription with the token from the link (#2592)."
  },
  type: "domain",
  api: {
    openApiPath: "openapi/modules/comments.openapi.yaml",
    basePath: "/api/v1/comments",
    routes: ["/api/v1/comments", SUBSCRIPTION_PAGE_PATH]
  },
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: [
      COMMENT_SUBMITTED_EVENT_TYPE,
      COMMENT_APPROVED_EVENT_TYPE,
      REPLY_CREATED_EVENT_TYPE
    ]
  },
  navigation: [
    {
      // `labelKey` is now genuinely rendered: `AdminLayout.astro` builds the
      // sidebar from `listModules()` via
      // `module-management/domain/sidebar-menu.ts`, and the key resolves
      // through `SIDEBAR_LABELS` there. The previous note here — "the sidebar
      // entry is added there by hand. Both must be kept in step" — described
      // the drift accurately; keeping two lists in step by hand is what let
      // three sibling modules ship nav entries pointing at 404s.
      //
      // `group: "content"` was dropped rather than corrected. `comments` sits
      // in `DEFAULT_MODULE_TYPE` as `engagement`, and that map wins over
      // `group`, so the value could never take effect.
      labelKey: "admin.layout.nav_comments",
      path: "/admin/comments",
      order: 60,
      requiredPermission: "comments.moderation.read"
    }
  ],
  screensPending: [
    {
      permission: "comments.moderation.delete",
      reason: "the moderation queue has no delete control yet"
    },
    {
      permission: "comments.settings.read",
      reason: "no comment settings screen yet"
    },
    {
      permission: "comments.settings.update",
      reason: "no comment settings screen yet"
    }
  ],
  permissions: [
    {
      activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
      action: "read",
      description:
        "Read this tenant's comment moderation queue (pending/reported/rejected/spam), search and filter by status"
    },
    {
      activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
      action: "approve",
      description:
        "Approve a pending comment so it is shown publicly — high-risk, idempotency-keyed, audited"
    },
    {
      activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
      action: "reject",
      description:
        "Reject a comment or mark it as spam (deny publication) — reason code required, audited"
    },
    {
      activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
      action: "archive",
      description:
        "Archive an approved comment (remove from public view, retain for history) — audited"
    },
    {
      activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
      action: "restore",
      description:
        "Restore a rejected/spam/archived comment back to pending review — high-risk, audited"
    },
    {
      activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
      action: "delete",
      description:
        "Soft-delete a comment (retain the row, remove content from public view) — high-risk, audited"
    },
    {
      activityCode: COMMENTS_SETTINGS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read this tenant's comment configuration (policy mode, moderation, anti-abuse thresholds, blocked terms)"
    },
    {
      activityCode: COMMENTS_SETTINGS_ACTIVITY_CODE,
      action: "update",
      description:
        "Update this tenant's comment configuration — changes the public comment surface (high-risk, audited)"
    }
  ],
  jobs: [
    {
      command: "bun run comments:retention",
      schedule: {
        mode: "cron",
        expression: "0 4 * * *",
        backlog: "bounded"
      },
      purpose:
        "Bounded, per-tenant retention/anonymization sweep: NULL author identity fields on comments older than the retention cutoff (retaining row + body + append-only moderation history), delete unconfirmed reply subscriptions past the confirmation window, and age abuse reports (anonymise the reporter hash and free text 90 days after the report was created, any status; delete 395 days after it was resolved, an open report is never deleted, Issue #1933). Skips a tenant whose comment content or report descriptor is under an active legal hold (legal hold overrides retention).",
      recommendedSchedule: "daily (off-peak)",
      safeInOfflineLan: true
    }
  ],
  /**
   * ADR-0094 wave 2 (Issue #557).
   *
   * The module with the most personal data per row in the whole base, and the
   * only one where the subject is frequently NOT a tenant user at all: a guest
   * commenter is identified by a hashed email and a hashed IP. ADR-0094 answers
   * per tenant user, so those rows are honestly out of reach here — each
   * descriptor says so rather than implying a coverage it does not have.
   */
  subjectData: [
    {
      key: "comments.comments",
      tableName: "awcms_comments_comments",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      subjectColumns: [
        { column: "author_user_id", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      // `author_display_name`, `author_email_masked` and `author_ip_hash` are
      // copied onto the comment at write time, so severing the identity leaves
      // the person's name sitting under their published words.
      erasure: "anonymize",
      rationale:
        "What this person wrote publicly, with the name, masked address and hashed IP captured alongside it. Their own words are theirs to export; the comment itself survives erasure with the author detached, because deleting a thread's replies would rewrite a conversation other people took part in. A comment left by a GUEST carries no tenant-user id and cannot be reached from a per-tenant subject request — ADR-0094 gives a non-member no request to make.",
      redactedColumns: ["author_email_hash", "author_ip_hash"],
      // The comment above names three columns copied onto the row at write
      // time, and until ADR-0108 the erasure wrote only the two that also
      // happened to be export-redacted. `author_display_name` and
      // `author_email_masked` stayed — the person's NAME sitting under their
      // published words, which is the exact thing this descriptor says
      // severance does not reach.
      //
      // `body_text` is deliberately NOT here: the comment survives with its
      // author detached (the position the rationale takes, and the same one
      // `blog_content.blog_posts` takes for an article), because deleting the
      // words would rewrite a conversation other people took part in.
      anonymizedColumns: [
        "author_email_hash",
        "author_ip_hash",
        "author_display_name",
        "author_email_masked"
      ]
    },
    {
      key: "comments.moderation_events",
      tableName: "awcms_comments_moderation_events",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      subjectColumns: [
        { column: "actor_user_id", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Moderation decisions this person made: what they approved, hid or removed, and the note they wrote. Held as their action rather than as content about them, and carrying nothing beyond their id."
    },
    {
      key: "comments.reports",
      tableName: "awcms_comments_reports",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      // Reporters are identified by hashed email and hashed IP only — by
      // design, so a moderator cannot read who reported whom. That design is
      // exactly what puts the rows beyond a per-tenant subject request.
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Abuse reports, deliberately pseudonymous: a report stores only a hash of the reporter's address and IP, with no tenant-user id, so no subject request can be matched to one. Retained rather than erased because the rows are the evidence behind a moderation decision, and because there is no key by which to find the right ones — a state the module owns and this descriptor states instead of implying coverage.",
      redactedColumns: ["reporter_email_hash", "reporter_ip_hash"]
    },
    {
      key: "comments.abuse_events",
      tableName: "awcms_comments_abuse_events",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Rate-limit and abuse telemetry keyed by hashed IP and a browser fingerprint hash, with no account link at all. Kept as the anti-abuse record it is; there is no column by which a subject could be found, and inventing one would mean attaching identity to traffic that was deliberately never attached.",
      redactedColumns: ["ip_hash", "fingerprint_hash"]
    },
    {
      key: "comments.reply_subscriptions",
      tableName: "awcms_comments_reply_subscriptions",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Reply notifications, addressed by an encrypted email and keyed by its hash rather than by an account — a subscriber need never have signed in. Unsubscribing is the in-band control for these rows and the confirmation mail carries the link; a per-tenant subject request has no id to match them on.",
      redactedColumns: [
        "subscriber_email_hash",
        "subscriber_email_encrypted",
        "unsubscribe_token_hash",
        "confirmation_token_hash",
        "previous_unsubscribe_token_hashes"
      ]
    },
    {
      key: "comments.settings",
      tableName: "awcms_comments_settings",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "updated_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "One row of tenant-wide comment policy. The subject appears only as the administrator who last changed it."
    },
    {
      key: "comments.threads",
      tableName: "awcms_comments_threads",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "A thread is the page comments hang from — a resource reference, a locale and counters. It holds no person at all; the people are in `comments.comments`, and the thread must outlive any one of them or their replies lose the conversation they belong to."
    }
  ],
  dataLifecycle: [
    {
      key: COMMENTS_ABUSE_EVENTS_LIFECYCLE_KEY,
      tableName: "awcms_comments_abuse_events",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "occurred_at",
      retentionClass: "system_event",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      defaultRetentionDays: 30,
      partition: {
        eligible: false,
        rationale:
          "Minimized anti-abuse telemetry (ip/fingerprint HASHES + reason + counts only), written only on a blocked submission — volume is bounded by abuse attempts. A short retention window plus the (tenant, occurred_at) index keeps the age-based purge cheap without partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "Privacy-first, minimized telemetry (hashes only, no raw PII). Retaining it longer via an archive would work against the module's own privacy posture; it is simply purged when stale."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "A straight age-based DELETE of stale abuse-telemetry rows — no soft-delete lifecycle, nothing references these rows once purged."
      },
      legalHold: { applicable: false, precedence: "not_applicable" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "occurred_at"],
          purpose:
            "awcms_comments_abuse_events_tenant_occurred_idx (sql/066) — the (tenant, cursor) composite the generic purge engine filters + orders by for its bounded age-based DELETE."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "No special backup/restore implications: minimized, derived, purgeable telemetry. A restore that omits this table loses only historical abuse counters.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        reason: "A log of refused comments without any state."
      }
    },
    {
      key: COMMENTS_REPLY_SUBSCRIPTIONS_LIFECYCLE_KEY,
      tableName: "awcms_comments_reply_subscriptions",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "communication_log",
      retentionMinDays: 90,
      retentionMaxDays: 1095,
      defaultRetentionDays: 365,
      partition: {
        eligible: false,
        rationale:
          "Opt-in reply-notify pointers (email HASH + encrypted reference), bounded by opted-in commenters. A moderate retention window plus the (tenant, created_at) index keeps the age-based purge cheap without partitioning. The comments:retention job separately deletes UNCONFIRMED subscriptions early; this generic purge ages out long-stale confirmed ones."
      },
      archive: {
        archivable: false,
        rationale:
          "Minimized, encrypted notify pointers — never a durable archive candidate (retaining a recipient reference longer would work against the module's privacy posture)."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "An age-based DELETE of long-stale subscriptions — deleting one only stops future reply notifications; nothing references the row afterward."
      },
      legalHold: { applicable: false, precedence: "not_applicable" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_comments_reply_subscriptions_created_idx (sql/066) — the (tenant, cursor) composite the generic purge engine filters + orders by."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "No special implications: minimized, purgeable opt-in pointers. A restore that omits this table loses only pending reply-notify opt-ins.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        stateColumns: [
          "confirmed",
          "confirmed_at",
          "confirmation_expires_at",
          "ended_at"
        ],
        reason:
          "A subscription covers the replies to one comment. It ends after the retention period, confirmed, ended or not, so that an address or its hash does not stay for ever."
      }
    },
    {
      key: COMMENTS_CONTENT_LIFECYCLE_KEY,
      tableName: "awcms_comments_comments",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "communication_log",
      retentionMinDays: 90,
      retentionMaxDays: 3650,
      defaultRetentionDays: 365,
      partition: {
        eligible: false,
        rationale:
          "User-generated content with an append-only moderation history and soft-delete lifecycle — updated in place (status transitions, edits), so it is NOT a safe age-based range-partition candidate. Retention here is anonymization (NULL author identity), not row deletion, owned by the comments:retention job."
      },
      archive: {
        archivable: false,
        rationale:
          "Comment content stays in the primary store for its lifetime; retention minimizes author PII in place rather than exporting an archive artifact."
      },
      deletion: {
        mode: "anonymize",
        rationale:
          "The retention sweep NULLs author identity fields on aged comments (retaining the row + body + moderation history) — a privacy minimization, never a hard delete, so threads/history stay coherent. Soft delete (status='deleted') is a separate moderator/author action, also non-destructive."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "status", "created_at"],
          purpose:
            "awcms_comments_comments_status_created_idx (sql/066) — supports the moderation queue and the retention sweep's aged-candidate scan."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact (archive.archivable is false). A restore reinstates content in its last-persisted moderation/anonymization state.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run comments:retention",
        purgeFunctionRef:
          "src/modules/comments/application/comment-retention.ts#anonymizeAgedComments",
        description:
          "Anonymizes (NULLs author identity on) comments older than COMMENTS_RETENTION_DAYS (default 365d) in bounded batches, skipping a tenant under an active legal hold on this descriptor. data_lifecycle may read this table for dry-run counts (read-only); the retention job owns all mutation."
      }
    },
    {
      // Issue #1933, owner decision of 9 December 2026 (#1690), class
      // "Telemetri". This replaces the ledger entry
      // (`TABLES_PREDATING_THE_RULE`) for `awcms_comments_reports`.
      key: COMMENTS_REPORTS_LIFECYCLE_KEY,
      tableName: "awcms_comments_reports",
      ownerModuleKey: COMMENTS_MODULE_KEY,
      scope: "tenant",
      // The cursor is the DELETION clock, the RESOLUTION: a report still `open`
      // is never deleted. `resolved_at` is stamped by a trigger and is not
      // writable by the worker (sql/985), which is what the delete floor rests
      // on. The 90-day anonymisation counts from `created_at`, any status.
      cursorColumn: "resolved_at",
      retentionClass: "analytics_telemetry",
      // The DELETE stage. It is not a suggestion: it is the floor sql/985
      // enforces on `awcms_worker` (a RESTRICTIVE DELETE policy), and it equals
      // the default, so lowering it needs a migration.
      retentionMinDays: REPORT_DELETE_AFTER_DAYS,
      retentionMaxDays: 730,
      defaultRetentionDays: REPORT_DELETE_AFTER_DAYS,
      partition: {
        eligible: false,
        rationale:
          "An abuse-report ledger bounded by the dedup index (one flag per comment, reporter address hash and reason) and by this retention window; the partial indexes of sql/985 keep both sweep passes cheap without partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "Moderation evidence for a comment that is itself retained; it is minimised (anonymised) and then deleted, never archived: retaining a reporter's free text longer would work against the module's privacy posture."
      },
      deletion: {
        mode: "anonymize",
        rationale: `Two stages. After ${REPORT_ANONYMIZE_AFTER_DAYS} days from the day the report was CREATED, in any status (an open report included), the reporter address hash is replaced by anonymized:<uuid> (unique per row, so the dedup index never collides and no new report is suppressed by it) and the free text 'detail' is emptied, keeping the reason, status and reported comment as moderation evidence. After ${REPORT_DELETE_AFTER_DAYS} days (13 months) from the day it was RESOLVED the row is hard-deleted; an open report is never deleted. A report row is referenced by nothing, so nothing is left dangling.`
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "resolved_at"],
          purpose:
            "awcms_comments_reports_resolved_idx (sql/985), partial on resolved status — the delete pass; awcms_comments_reports_anonymize_idx (tenant, created_at), partial on not-yet-anonymised rows — the anonymise pass."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact (archive.archivable is false). Restoring a backup older than the windows revives reports already anonymised or deleted: the sweep re-applies both stages on its next run.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run comments:retention",
        purgeFunctionRef:
          "src/modules/comments/application/comment-retention.ts#anonymizeResolvedReports",
        description: `Deletes reports resolved more than ${REPORT_DELETE_AFTER_DAYS} days ago (purgeResolvedReports), then anonymises (replaces the reporter address hash with anonymized:<uuid> and empties the free text of) reports created more than ${REPORT_ANONYMIZE_AFTER_DAYS} days ago in any status, an open report included, in bounded batches per tenant, skipping a tenant under an active legal hold on this descriptor. The database clock decides; sql/985 binds awcms_worker to the same windows (UPDATE guard trigger and RESTRICTIVE DELETE floor, pinned and probed by security:readiness). data_lifecycle reads this table only for the dry-run backlog count.`
      }
    }
  ],
  // Issue #1397: legacy tables whose row count does not follow time or traffic.
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_comments_settings",
        reason:
          "sql/066: the primary key is tenant_id, so at most one row per tenant, updated in place. Written only by the settings upsert in application/comment-settings-directory.ts. Grows only with the number of tenants."
      }
    ]
  }
});
