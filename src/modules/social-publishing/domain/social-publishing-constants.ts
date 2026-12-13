/**
 * `social_publishing` constants (Issue #1145, ADR-0157). No imports, so the
 * module descriptor, the domain-event registry and the contract tests reference
 * the same literals.
 */
export const SOCIAL_PUBLISHING_MODULE_KEY = "social_publishing";

/**
 * The deployment switch. Off unless the value is exactly `"true"`: with it
 * unset, the composition roots keep `blog_content`'s no-op adapter, every route
 * answers `503 SOCIAL_PUBLISHING_DISABLED` after authorization, and the
 * dispatcher claims nothing. Read on every call (never cached) so a test or an
 * operator toggling it takes effect at once.
 */
export function isSocialPublishingEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.SOCIAL_PUBLISHING_ENABLED === "true";
}

/**
 * The Facebook Pages connector's switch (Issue #1146). Off unless exactly
 * `"true"`, and meaningless without {@link isSocialPublishingEnabled}. While it
 * is off: the registry has no Facebook adapter (enqueue refuses a Facebook
 * account with `PROVIDER_ADAPTER_UNAVAILABLE`), and the dispatcher is composed
 * with the credential port that refuses every request, so NO social credential
 * is decrypted by anything. Read on every call.
 */
export function isSocialPublishingFacebookEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    isSocialPublishingEnabled(env) &&
    env.SOCIAL_PUBLISHING_FACEBOOK_ENABLED === "true"
  );
}

/**
 * The Q10 gate (ADR-0174, owner decision of 2026-12-01 and 2026-12-09): Meta app
 * review and business verification are a HARD gate before the Instagram
 * connector is production-ready, so it is composed only on an EXPLICIT
 * non-production deployment (`APP_ENV` exactly `development` or `test`). Unset,
 * blank or any other value counts as production and fails closed (the rule the
 * token jobs already apply, security audit L5 of PR #1638). Lifting the gate is
 * a reviewed code change after the review and the verification, never an
 * environment value.
 */
export function isExplicitlyNonProduction(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const appEnv = env.APP_ENV?.trim();

  return appEnv === "development" || appEnv === "test";
}

/**
 * The Instagram Professional connector's switch (Issue #1147). Off unless
 * exactly `"true"`, meaningless without {@link isSocialPublishingEnabled}, and
 * refused outside an explicit non-production deployment (the Q10 gate, see
 * {@link isExplicitlyNonProduction}). While it is off: the registry has no
 * Instagram adapter (enqueue refuses an Instagram account with
 * `PROVIDER_ADAPTER_UNAVAILABLE`) and, unless another connector is on, the
 * dispatcher is composed with the credential port that refuses every request,
 * so NO social credential is decrypted. Read on every call.
 */
export function isSocialPublishingInstagramEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    isSocialPublishingEnabled(env) &&
    env.SOCIAL_PUBLISHING_INSTAGRAM_ENABLED === "true" &&
    isExplicitlyNonProduction(env)
  );
}

/**
 * The Instagram token jobs' switch (Issue #1147): the exchange of an
 * authorisation code and the refresh of the token, and with them the web
 * process's authorisation start (`social-oauth-adapters.ts`). Off unless
 * exactly `"true"`. It lives HERE, in the domain constants, and not beside the
 * exchanger: the web composition root must be able to read the switch without
 * its import closure reaching the token-minting code (audit M2 of PR #1952).
 */
export function isSocialTokenInstagramEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.SOCIAL_TOKEN_INSTAGRAM_ENABLED === "true";
}

/**
 * The Telegram channel connector's switch (Issue #1157, ADR-0152 E3 and TG9).
 * Off unless exactly `"true"`, and meaningless without
 * {@link isSocialPublishingEnabled}. While it is off: the registry has no
 * Telegram adapter (enqueue refuses a Telegram channel with
 * `PROVIDER_ADAPTER_UNAVAILABLE`), the channel-rights verification pass does
 * not run, and, unless another connector is on, the dispatcher is composed with
 * the credential port that refuses every request, so NO bot token is decrypted.
 * Read on every call.
 */
export function isSocialPublishingTelegramEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    isSocialPublishingEnabled(env) &&
    env.SOCIAL_PUBLISHING_TELEGRAM_ENABLED === "true"
  );
}

export const TELEGRAM_VERIFY_BUDGET_DEFAULT_SECONDS = 20;
export const TELEGRAM_VERIFY_BUDGET_MIN_SECONDS = 5;
export const TELEGRAM_VERIFY_BUDGET_MAX_SECONDS = 120;

/**
 * The wall-clock budget, in milliseconds, of ONE tenant's Telegram channel
 * verification pass (`SOCIAL_PUBLISHING_TELEGRAM_VERIFY_BUDGET_SECONDS`, default
 * 20, bounded to 5..120; a blank, non-integer or out-of-range value falls back
 * to the default, never to "unbounded"). The pass runs before the tenant's
 * publish claim, so without a bound a Telegram outage (20 channels x 2 calls x
 * the call timeout) would hold every tenant's publications behind it. A channel
 * the budget did not reach stays `pending` (fail-closed) and is asked at the
 * next pass.
 */
export function telegramVerifyBudgetMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw =
    env.SOCIAL_PUBLISHING_TELEGRAM_VERIFY_BUDGET_SECONDS?.trim() ?? "";
  const value = /^[0-9]{1,4}$/.test(raw)
    ? Number(raw)
    : TELEGRAM_VERIFY_BUDGET_DEFAULT_SECONDS;

  return (
    (value >= TELEGRAM_VERIFY_BUDGET_MIN_SECONDS &&
    value <= TELEGRAM_VERIFY_BUDGET_MAX_SECONDS
      ? value
      : TELEGRAM_VERIFY_BUDGET_DEFAULT_SECONDS) * 1000
  );
}

/**
 * Whether the dispatcher may be composed with the REAL publish credential port
 * (ADR-0157 section 6). True only when at least one connector is switched on:
 * Facebook Pages, Instagram Professional or the Telegram channel connector.
 */
export function isSocialPublishCredentialPathEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    isSocialPublishingFacebookEnabled(env) ||
    isSocialPublishingInstagramEnabled(env) ||
    isSocialPublishingTelegramEnabled(env)
  );
}

/** The three events `blog_content` can raise, as `SocialPublishingTriggerEvent` names them. */
export const SOCIAL_PUBLISH_TRIGGERS = [
  "post_published",
  "scheduled_published",
  "manual_editor_action"
] as const;

export type SocialPublishTrigger = (typeof SOCIAL_PUBLISH_TRIGGERS)[number];

export function isSocialPublishTrigger(
  value: unknown
): value is SocialPublishTrigger {
  return (
    typeof value === "string" &&
    (SOCIAL_PUBLISH_TRIGGERS as readonly string[]).includes(value)
  );
}

export const PUBLICATION_SOURCE_KINDS = ["article", "manual"] as const;
export type PublicationSourceKind = (typeof PUBLICATION_SOURCE_KINDS)[number];

/** Approval and cancellation lifecycle of a publication. The publish status is derived from its jobs. */
export const PUBLICATION_STATES = [
  "pending_approval",
  "ready",
  "cancelled",
  "refused"
] as const;
export type PublicationState = (typeof PUBLICATION_STATES)[number];

export const JOB_STATUSES = [
  "queued",
  "publishing",
  "retry_wait",
  "published",
  "failed",
  "cancelled",
  /**
   * The request may have reached the provider and published (a timeout, or an
   * adapter that threw, after the request was sent). The dispatcher NEVER retries
   * it; an operator reconciles and retries with an explicit confirmation.
   */
  "needs_reconciliation"
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** The closed vocabulary of content shapes a job can have. This slice produces `text` and `image`. */
export const PUBLISH_VARIANTS = [
  "text",
  "image",
  "video",
  "short",
  "story"
] as const;
export type PublishVariant = (typeof PUBLISH_VARIANTS)[number];

/** Derived from a publication's jobs; never stored. */
export const AGGREGATE_STATUSES = [
  "refused",
  "needs_reconciliation",
  "pending_approval",
  "queued",
  "in_progress",
  "partially_published",
  "published",
  "failed",
  "cancelled"
] as const;
export type AggregateStatus = (typeof AGGREGATE_STATUSES)[number];

export const MAX_TARGET_ACCOUNTS = 20;
export const MAX_TITLE_LENGTH = 300;
export const MAX_CAPTION_LENGTH = 2000;
export const MAX_LINK_LENGTH = 2048;

/** Media a social post may carry, whatever a provider's own map says: the intersection with the provider's map applies at enqueue. */
export const SOCIAL_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp"
] as const;
export const SOCIAL_MEDIA_MAX_BYTES = 10 * 1024 * 1024;

export const DEFAULT_JOB_MAX_ATTEMPTS = 5;
/** A job held for a recoverable account problem stops waiting after this many holds. */
export const MAX_HOLDS = 12;
export const HOLD_DELAY_MINUTES = 15;
export const DISPATCH_LEASE_MINUTES = 5;
export const DISPATCH_DEFAULT_LIMIT = 10;
export const DISPATCH_PER_ACCOUNT_BATCH = 3;
export const DEFAULT_ACCOUNT_DAILY_CAP = 25;
export const PROVIDER_CALL_TIMEOUT_MS = 20_000;

export function socialPublishBreakerKey(accountId: string): string {
  return `social_publishing:account:${accountId}`;
}

export const SOCIAL_PUBLISHING_EVENT_VERSION = "1.0";
export const SOCIAL_PUBLICATION_QUEUED_EVENT_TYPE =
  "awcms.social_publishing.publication.queued";
export const SOCIAL_PUBLICATION_CANCELLED_EVENT_TYPE =
  "awcms.social_publishing.publication.cancelled";
export const SOCIAL_JOB_PUBLISHED_EVENT_TYPE =
  "awcms.social_publishing.job.published";
export const SOCIAL_JOB_FAILED_EVENT_TYPE =
  "awcms.social_publishing.job.failed";
export const SOCIAL_PUBLICATION_AGGREGATE_TYPE = "social_publication";
export const SOCIAL_JOB_AGGREGATE_TYPE = "social_publish_job";

export const PUBLICATIONS_ACTIVITY_CODE = "publications";
export const JOBS_ACTIVITY_CODE = "jobs";
export const RULES_ACTIVITY_CODE = "rules";
export const SETTINGS_ACTIVITY_CODE = "settings";

export const SOCIAL_PUBLISHING_GUARDS = {
  publicationsRead: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: PUBLICATIONS_ACTIVITY_CODE,
    action: "read"
  },
  publicationsPublish: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: PUBLICATIONS_ACTIVITY_CODE,
    action: "publish"
  },
  publicationsSchedule: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: PUBLICATIONS_ACTIVITY_CODE,
    action: "schedule"
  },
  publicationsApprove: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: PUBLICATIONS_ACTIVITY_CODE,
    action: "approve"
  },
  publicationsCancel: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: PUBLICATIONS_ACTIVITY_CODE,
    action: "cancel"
  },
  jobsRetry: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: JOBS_ACTIVITY_CODE,
    action: "retry"
  },
  rulesRead: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: RULES_ACTIVITY_CODE,
    action: "read"
  },
  rulesConfigure: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: RULES_ACTIVITY_CODE,
    action: "configure"
  },
  settingsConfigure: {
    moduleKey: SOCIAL_PUBLISHING_MODULE_KEY,
    activityCode: SETTINGS_ACTIVITY_CODE,
    action: "configure"
  }
} as const;
