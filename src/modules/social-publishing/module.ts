/**
 * `social_publishing` -- account-scoped publication intents and per-account
 * publish jobs behind the existing `SocialPublishingPort` (Issue #1145,
 * ADR-0157, ADR-0148 capability C3).
 */
import { defineModule } from "../_shared/module-contract";
import type {
  HighVolumeTableDescriptor,
  LifecycleIndexRequirement,
  SubjectDataDescriptor
} from "../_shared/module-contract";
import {
  SOCIAL_JOB_FAILED_EVENT_TYPE,
  SOCIAL_JOB_PUBLISHED_EVENT_TYPE,
  SOCIAL_PUBLICATION_CANCELLED_EVENT_TYPE,
  SOCIAL_PUBLICATION_QUEUED_EVENT_TYPE,
  SOCIAL_PUBLISHING_MODULE_KEY
} from "./domain/social-publishing-constants";
import {
  SOCIAL_PUBLICATIONS_LIFECYCLE_KEY,
  SOCIAL_PUBLISHING_DEFAULT_RETENTION_DAYS,
  SOCIAL_PUBLISHING_RETENTION_MAX_DAYS,
  SOCIAL_PUBLISHING_RETENTION_MIN_DAYS,
  SOCIAL_PUBLISH_ATTEMPTS_LIFECYCLE_KEY,
  SOCIAL_PUBLISH_JOBS_LIFECYCLE_KEY
} from "./domain/social-publishing-lifecycle";

/**
 * One retention descriptor of the publication evidence. All three share the
 * window, the delegated adopter and the reasons that are not per-table.
 */
function lifecycle(input: {
  key: string;
  tableName: string;
  cursorColumn?: string;
  partitionRationale: string;
  deletionRationale: string;
  index: LifecycleIndexRequirement;
  batchLimit: number;
}): HighVolumeTableDescriptor {
  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    scope: "tenant",
    cursorColumn: input.cursorColumn ?? "terminal_at",
    retentionClass: "communication_log",
    retentionMinDays: SOCIAL_PUBLISHING_RETENTION_MIN_DAYS,
    retentionMaxDays: SOCIAL_PUBLISHING_RETENTION_MAX_DAYS,
    defaultRetentionDays: SOCIAL_PUBLISHING_DEFAULT_RETENTION_DAYS,
    partition: { eligible: false, rationale: input.partitionRationale },
    archive: {
      archivable: false,
      rationale:
        "The content is the tenant's own public communication and the provider holds the post itself; a second archived copy of a caption and a link, kept past the window the tenant's evidence needs, protects nothing. A legal hold, not an archive, is how a dispute keeps it."
    },
    deletion: { mode: "hard_delete", rationale: input.deletionRationale },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [input.index],
    batchLimit: input.batchLimit,
    backupRestoreNotes:
      "Included in ordinary full-database backup/restore; no standalone archive artifact exists. A restore can bring back publications past the window: run the retention purge after restoring. A job restored in a non-terminal state is pending work again, exactly as it was, and is never deleted by the purge.",
    executionMode: "delegated",
    existingAdopter: {
      jobCommand: "bun run social-publishing:retention:purge",
      purgeFunctionRef:
        "src/modules/social-publishing/application/social-publishing-retention-purge.ts#purgeSocialPublishing",
      description:
        "Deletes whole publications (attempts, then jobs, then the publication) whose every job is terminal and older than the window, in bounded batches, in one transaction per batch. Skips the tenant when a legal hold covers any of social_publishing.publications, .jobs or .attempts."
    }
  };
}

/** Tenant-user stamps only: the row says nothing ABOUT a person, so anonymising the identity makes each stamp resolve to nobody (ADR-0094). */
function stamps(input: {
  key: string;
  tableName: string;
  columns: string[];
  rationale: string;
}): SubjectDataDescriptor {
  return {
    key: `${SOCIAL_PUBLISHING_MODULE_KEY}.${input.key}`,
    tableName: input.tableName,
    ownerModuleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    subjectColumns: input.columns.map((column) => ({
      column,
      references: "tenant_user" as const
    })),
    exportable: false,
    erasure: "severed_with_subject_row",
    rationale: input.rationale
  };
}

export const socialPublishingModule = defineModule({
  key: SOCIAL_PUBLISHING_MODULE_KEY,
  name: "Social Publishing",
  version: "0.1.0",
  /**
   * `experimental`, deliberately, after the operator screens landed (Issue
   * #1634): the module is OFF by default (`SOCIAL_PUBLISHING_ENABLED`) and its
   * only connector sits behind its own flag, which is also OFF. The screens exist
   * (`/admin/social-publishing`, `/new`, `/{id}`, `/rules`), so ADR-0021
   * criterion 1 is met; flipping the module to `active` is a separate decision
   * for when a connector is switched on, not part of the screens.
   */
  status: "experimental",
  // Moved here instead of raising `APP_BUDGET_BYTES` (Issue #1461): +5,007 B
  // for the three operator-screen page scripts (`/admin/social-publishing/[id]`,
  // `/new`, `/rules`) and their shared pure body-builder (#1634). The list
  // ships no script. The effective APP budget grows by exactly this.
  // Re-measured after rebasing onto main (2026-12-07): CI measured the APP
  // surface 259 B over the effective budget, so +399 B (259 B + the usual
  // 140 B margin).
  clientAssetAllowance: {
    appBytes: 5_406,
    reason:
      "Social-publishing operator screens: publication detail actions, new publication and rules page scripts plus the shared body builder (#1634)."
  },
  description:
    "Account-scoped social publishing (Issue #1145, ADR-0157, ADR-0148 capability C3) behind the existing `SocialPublishingPort` that `blog_content` calls when an article is published. One publication (an immutable content snapshot: text, link and a media object verified through `media_library` for type, size and rights status) fans out to ONE JOB PER TARGET `channel_account`, idempotent per (article, trigger, account) by a unique key; a job names the account and holds no token and no secret reference, because the dispatcher resolves the credential for that account at dispatch time through the dispatcher-only `ChannelPublisherCredentialPort`. A tenant can require approval (the default; a manual publication cannot be approved by its creator) and schedule a publication. Provider adapters are plug-ins behind a `SocialPublishAdapter` interface with a per-provider capability map that is a CEILING and never a grant: content the map cannot carry is REFUSED, never downgraded, and an account still needs a granted `publish` capability with evidence, a connected account and an active connection, re-checked at enqueue and at dispatch (revoked or disabled fails the job, degraded or expired holds it, nothing is ever rerouted to another account or provider). The dispatcher claims with a lease, enforces fair share and a per-account daily cap under an advisory lock, calls the provider OUTSIDE any transaction through an `ssrfSafeFetch` client with a timeout and a per-account circuit breaker, and finalises with a compare-and-set; a published job is terminal (database trigger), so a partial failure of a sibling never replays it and never alters the source article. Ships TWO connectors. The first is Facebook Pages (Issue #1146: Graph API v27.0 `/{page-id}/feed` and `/{page-id}/photos` with the Page access token, text and image only, no provider dedupe key so an unknown outcome waits for an operator, a token Graph refuses degrades the account), behind its own switch SOCIAL_PUBLISHING_FACEBOOK_ENABLED (default off). A second connector, Telegram channels (Issue #1157, ADR-0180: `sendMessage` and `sendPhoto` by a bot that is an administrator with the post right, which the dispatcher verifies BEFORE a channel account can be scheduled and re-reads right before every post, through the fixed-body definer `awcms_social_report_telegram_channel_check`; no idempotency key, so an unknown outcome waits for an operator), is behind SOCIAL_PUBLISHING_TELEGRAM_ENABLED (default off). The dispatch job runs only as its own DB role `awcms_social_dispatch` (sql/358, sql/373, sql/570) and composes the real credential path only behind a connector's switch. Instagram Professional (Issue #1147: Instagram API with Instagram Login on graph.instagram.com, an image post is a media container then `media_publish`, JPEG only, an identity check of the token against the account on every publish, no provider dedupe key so an unknown outcome waits for an operator) is behind SOCIAL_PUBLISHING_INSTAGRAM_ENABLED and is refused outside an explicit non-production deployment until Meta app review (ADR-0174 Q10). The other connectors are #1148 to #1151, each with its own provider approval. Off by default (SOCIAL_PUBLISHING_ENABLED); the composition roots swap `blog_content`'s no-op adapter for the real one only when it is on, and each tenant also opts in (auto_publish_enabled, default false).",
  dependencies: [
    "tenant_admin",
    "identity_access",
    "logging",
    "domain_event_runtime"
  ],
  type: "system",
  capabilities: {
    provides: ["social_publishing"],
    // Soft edges, NOT `dependencies`: switching `channel_accounts` or
    // `media_library` off must not strand a tenant's queue or break an article's
    // publication. `channel_accounts` is loaded lazily
    // (`infrastructure/channel-account-port-loader.ts`); the credential adapter is
    // composed only by `scripts/social-publishing-dispatch.ts`.
    consumes: [
      {
        capability: "channel_account",
        providedBy: "channel_accounts",
        optional: true
      },
      {
        capability: "media_library",
        providedBy: "media_library",
        optional: true
      },
      // ADR-0157 L8: the dispatcher re-checks the source article just before a
      // provider call. Composed by `scripts/social-publishing-dispatch.ts`.
      {
        capability: "article_publication_status",
        providedBy: "blog_content",
        optional: true
      }
    ]
  },
  api: {
    openApiPath: "openapi/modules/social-publishing.openapi.yaml",
    basePath: "/api/v1/social-publishing"
  },
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: [
      SOCIAL_PUBLICATION_QUEUED_EVENT_TYPE,
      SOCIAL_PUBLICATION_CANCELLED_EVENT_TYPE,
      SOCIAL_JOB_PUBLISHED_EVENT_TYPE,
      SOCIAL_JOB_FAILED_EVENT_TYPE
    ],
    subscribes: []
  },
  navigation: [
    {
      labelKey: "admin.layout.nav_social_publishing",
      path: "/admin/social-publishing",
      order: 88,
      requiredPermission: "social_publishing.publications.read"
    },
    {
      labelKey: "admin.layout.nav_social_publishing_rules",
      path: "/admin/social-publishing/rules",
      order: 89,
      requiredPermission: "social_publishing.rules.read"
    },
    {
      labelKey: "admin.layout.nav_social_publishing_new",
      path: "/admin/social-publishing/new",
      order: 90,
      requiredPermission: "social_publishing.publications.publish"
    }
  ],
  /**
   * Nine permissions, every one enforced by an endpoint added in the same change
   * and seeded by `sql/331`. Using an account is additionally gated by the
   * per-account access of `channel_accounts`.
   */
  permissions: [
    {
      activityCode: "publications",
      action: "read",
      description:
        "Read this tenant's social publications, their per-account jobs and derived status (never a credential)"
    },
    {
      activityCode: "publications",
      action: "publish",
      description:
        "Create a social publication for chosen connected accounts, now or at a scheduled time (high-risk, audited at warning)"
    },
    {
      activityCode: "publications",
      action: "schedule",
      description:
        "Change when a social publication that has not been dispatched goes out (high-risk, audited)"
    },
    {
      activityCode: "publications",
      action: "approve",
      description:
        "Approve a social publication that is waiting for approval; the creator cannot approve their own (high-risk, audited at warning)"
    },
    {
      activityCode: "publications",
      action: "cancel",
      description:
        "Cancel a social publication; jobs already published are untouched (high-risk, audited)"
    },
    {
      activityCode: "jobs",
      action: "retry",
      description:
        "Retry one failed per-account social publish job; a published job can never be retried (audited)"
    },
    {
      activityCode: "rules",
      action: "read",
      description:
        "Read the social publish rules and this tenant's social publishing settings"
    },
    {
      activityCode: "rules",
      action: "configure",
      description:
        "Add, enable or disable the rule that publishes an article event to a connected account (high-risk, audited at warning)"
    },
    {
      activityCode: "settings",
      action: "configure",
      description:
        "Switch automatic publishing and the approval requirement for this tenant (high-risk, audited at warning)"
    }
  ],
  environment: {
    rules: [
      // ADR-0174 slice S2; moved from the central RULES by Issue #1466. The
      // Facebook exchange switch (default off, refused in production until Meta
      // app review, Q10; the cross-rule stays in validate-env.ts) and the public
      // Meta app id. The token job's own login (SOCIAL_TOKEN_DATABASE_URL) stays
      // central beside the other dedicated-role logins, and the app SECRET is
      // deliberately not a rule: config:validate refuses it in the web
      // application's environment.
      { name: "SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED", type: "bool" },
      { name: "SOCIAL_META_APP_ID", type: "string" },
      // Issue #1147: the Instagram connector's token jobs switch (exchange and
      // refresh, default off, refused in production like the Facebook one) and
      // the public Instagram App ID. Its app SECRET is deliberately not a rule
      // either: `SOCIAL_META_APP_SECRET_INSTAGRAM` is refused in the web
      // application's environment by the same prefix guard.
      { name: "SOCIAL_TOKEN_INSTAGRAM_ENABLED", type: "bool" },
      { name: "SOCIAL_INSTAGRAM_APP_ID", type: "string" },
      // ADR-0174 slice S3, owner decision Q7: the INITIAL refresh window (days
      // before expiry, 14) and retry interval (minutes after a failure, 60),
      // configurable until a measured baseline replaces them. The job refuses
      // a value outside 1-180 days and 1-120 minutes (a descriptor rule has
      // only a minimum).
      { name: "SOCIAL_TOKEN_REFRESH_WINDOW_DAYS", type: "int", min: 1 },
      { name: "SOCIAL_TOKEN_REFRESH_RETRY_MINUTES", type: "int", min: 1 }
    ]
  },
  jobs: [
    {
      command: "bun run social-publishing:dispatch",
      schedule: {
        mode: "cron",
        expression: "1-59/2 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Verify Telegram channels' bot rights (Issue #1157), then drain the due social publish queue (claim lease, per-account fair share and daily cap, account re-check, provider call outside any transaction, retry/backoff, per-account circuit breaker) for every active tenant.",
      recommendedSchedule: "Every 2 minutes via cron/systemd timer.",
      environmentNotes:
        'No-op when SOCIAL_PUBLISHING_ENABLED is not "true". Connects ONLY as the dedicated role awcms_social_dispatch through SOCIAL_PUBLISHING_DATABASE_URL (no fallback; the role ships NOLOGIN, must be a member of no other role, and is checked at start) and holds CHANNEL_SECRETS_ENCRYPTION_KEYS, but composes the credential path only when SOCIAL_PUBLISHING_FACEBOOK_ENABLED="true", SOCIAL_PUBLISHING_INSTAGRAM_ENABLED="true" (explicit non-production only) or SOCIAL_PUBLISHING_TELEGRAM_ENABLED="true" (default off: every credential request is refused and nothing is decrypted). With the Telegram switch on, each pass also verifies the pending and degraded Telegram channels of every tenant before it claims (ADR-0180, sql/570). ADR-0157 section 6. Requires outbound HTTPS to the providers; on an offline/LAN deployment it stays a no-op.',
      safeInOfflineLan: true
    },
    {
      command: "bun run social-publishing:token-exchange",
      schedule: {
        mode: "cron",
        expression: "* * * * *",
        backlog: "bounded"
      },
      purpose:
        "Finish OAuth hand-offs (ADR-0174 slice S2): claim the oldest pending hand-off (code and verifier decrypted then deleted, so a code is exchanged at most once), exchange it with the provider outside any transaction, derive one least-privilege connection per Facebook Page and discard the user token, or fail it; fail hand-offs a crashed run left claimed; revoke Page connections no account claimed within 24 hours; erase the tokens of conversation grants that ended (ADR-0205), for every active tenant.",
      recommendedSchedule: "Every minute via cron/systemd timer.",
      environmentNotes:
        'No-op when SOCIAL_PUBLISHING_ENABLED is not "true", or when SOCIAL_TOKEN_DATABASE_URL is unset and no connector is switched on. Connects ONLY as the dedicated role awcms_social_token through SOCIAL_TOKEN_DATABASE_URL (no fallback; the role ships NOLOGIN, must be a member of no other role, and is checked at start; it refuses to run next to another database login) and holds CHANNEL_SECRETS_ENCRYPTION_KEYS. Calls a provider only when that connector is switched on: SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED (default off, refused unless APP_ENV is explicitly development or test, until Meta app review, ADR-0174 Q10) with SOCIAL_META_APP_ID and SOCIAL_META_APP_SECRET, the app secret living in this job only (ADR-0174 Q5). One run at a time (advisory lock). Exits non-zero when a tenant or a connection fails. Requires outbound HTTPS only with a connector on; on an offline/LAN deployment it stays a no-op.',
      safeInOfflineLan: true
    },
    {
      command: "bun run social-publishing:token-refresh",
      schedule: {
        mode: "cron",
        expression: "*/5 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Keep live social connections ahead of token expiry (ADR-0174 slice S3): select the active connections whose token expires inside the refresh window (14 days by default), nearest expiry first, lease each (one winner), refresh through the connector with no transaction open and a per-provider circuit breaker, enforce the per-provider scope allow-list, and swap the tokens atomically (insert the new, repoint and delete the old in one statement); back off (hourly unless the connector asks for less) or end the grant on failure with an audit row of closed values, for every active tenant.",
      recommendedSchedule: "Every 5 minutes via cron/systemd timer.",
      environmentNotes:
        'No-op when SOCIAL_PUBLISHING_ENABLED is not "true", or when no refresher is composed (no connector registers one yet: a Facebook Page token has no refresh). Connects ONLY as the dedicated role awcms_social_token through SOCIAL_TOKEN_DATABASE_URL (no fallback; delivered by the job-only secret file /etc/awcms/job-secrets/social-publishing:token-refresh.env, never the web container; the role ships NOLOGIN, must be a member of no other role, and is checked at start; it refuses to run next to another database login) and holds CHANNEL_SECRETS_ENCRYPTION_KEYS. SOCIAL_TOKEN_REFRESH_WINDOW_DAYS (default 14, 1-180) and SOCIAL_TOKEN_REFRESH_RETRY_MINUTES (default 60, 1-120) are the initial owner values (Q7), configurable. One run at a time (advisory lock). Exits non-zero when a tenant or a connection fails unexpectedly. Requires outbound HTTPS only with a connector on; on an offline/LAN deployment it stays a no-op.',
      safeInOfflineLan: true
    },
    {
      command: "bun run social-publishing:retention:purge",
      schedule: {
        mode: "cron",
        expression: "35 4 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete whole social publications (attempts, then jobs, then the publication) whose every job is terminal and older than the retention window (default 730 days, never under 365), for every tenant (legal-hold gated, bounded batches). Never deletes a waiting job, a job awaiting reconciliation or a publication awaiting approval.",
      recommendedSchedule: "Daily, off-peak.",
      environmentNotes:
        "Runs regardless of SOCIAL_PUBLISHING_ENABLED: a deployment that switched the module off still holds rows from when it was on. Runs as awcms_worker; sql/357 refuses that role a DELETE of anything younger than 365 days or not terminal.",
      safeInOfflineLan: true
    }
  ],
  /**
   * Publication evidence retention (Issue #1145, an admission condition of
   * ADR-0157). The three tables are ONE record (a publication, its jobs, their
   * attempts) and are purged together by one delegated adopter; a legal hold on
   * any of the three keys stops it. Default 730 days, bounded 365..3650: a
   * proposed default for the owner to confirm (docs/awcms/social-publishing.md).
   */
  dataLifecycle: [
    lifecycle({
      key: SOCIAL_PUBLICATIONS_LIFECYCLE_KEY,
      tableName: "awcms_social_publications",
      partitionRationale:
        "Authored by editorial action, not by traffic: one row per article event or manual publication, so the live set is small and the tail is deleted rather than kept.",
      deletionRationale:
        "Only a publication that is ready, cancelled or refused, older than the window, and whose EVERY job is terminal and older than the window is eligible, and only after its jobs and attempts went in the same transaction. A pending_approval publication waits for a person. sql/357 refuses the worker anything younger than 365 days.",
      index: {
        columns: ["tenant_id", "terminal_at"],
        purpose:
          "awcms_social_publications_retention_idx (sql/357) -- the purge's own path over the states it may remove."
      },
      batchLimit: 200
    }),
    lifecycle({
      key: SOCIAL_PUBLISH_JOBS_LIFECYCLE_KEY,
      tableName: "awcms_social_publish_jobs",
      partitionRationale:
        "One row per (publication, account): bounded by the publications' count times the accounts a tenant connected, deleted with its publication.",
      deletionRationale:
        "Deleted only as part of a whole eligible publication, and only when terminal (published, failed, cancelled). A queued, retrying, in-flight or needs_reconciliation job is pending work or an open question about whether a post exists, never history. sql/357 refuses the worker a non-terminal or younger job.",
      index: {
        columns: ["tenant_id", "terminal_at"],
        purpose:
          "awcms_social_publish_jobs_retention_idx (sql/357) -- (tenant, terminal_at) over terminal jobs; jobs are deleted with their publication through awcms_social_publish_jobs_publication_idx (sql/330)."
      },
      batchLimit: 5000
    }),
    lifecycle({
      key: SOCIAL_PUBLISH_ATTEMPTS_LIFECYCLE_KEY,
      tableName: "awcms_social_publish_attempts",
      cursorColumn: "created_at",
      partitionRationale:
        "At most one row per attempt of a job (bounded by max_attempts), deleted with its job.",
      deletionRationale:
        "Deleted before its job (foreign key order), only for a job that is itself being purged. An attempt row holds an outcome word, a fixed code and a fixed phrase, never content or a credential.",
      index: {
        columns: ["tenant_id", "job_id"],
        purpose:
          "awcms_social_publish_attempts_job_idx (sql/330) -- attempts are found and deleted by their job."
      },
      batchLimit: 50000
    })
  ],
  /**
   * ADR-0094. The module records WHO composed, approved or cancelled a
   * publication and who configured a rule; it says nothing about the person.
   * Anonymising the identity makes each stamp resolve to nobody. The content is
   * the tenant's own public communication, not data about a person.
   */
  subjectData: [
    stamps({
      key: "settings",
      tableName: "awcms_social_publishing_settings",
      columns: ["updated_by"],
      rationale:
        "Two tenant switches. The only person-shaped column is the stamp of the administrator who last changed them."
    }),
    stamps({
      key: "rules",
      tableName: "awcms_social_publish_rules",
      columns: ["created_by", "updated_by"],
      rationale:
        "Which connected account an article event publishes to. The only person-shaped columns are the stamps of the administrators who added or changed the rule."
    }),
    stamps({
      key: "publications",
      tableName: "awcms_social_publications",
      columns: ["created_by", "approved_by", "cancelled_by"],
      rationale:
        "A publication the tenant composed for its own public social accounts: an immutable snapshot of content the tenant chose to publish. It is not data about a person; its only person-shaped columns are the stamps of who composed, approved or cancelled it, which resolve to nobody once that identity is anonymised."
    }),
    stamps({
      key: "jobs",
      tableName: "awcms_social_publish_jobs",
      columns: ["created_by"],
      rationale:
        "One publish job per target account. It names an account and the provider's post id; the only person-shaped column is the stamp of the person who composed the publication."
    }),
    {
      key: `${SOCIAL_PUBLISHING_MODULE_KEY}.attempts`,
      tableName: "awcms_social_publish_attempts",
      ownerModuleKey: SOCIAL_PUBLISHING_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Per-attempt outcome of a job: an outcome word, a fixed code and a fixed phrase. No column names a person and none holds a caption, a provider body or a credential, so there is nothing to export or anonymise."
    }
  ]
});
