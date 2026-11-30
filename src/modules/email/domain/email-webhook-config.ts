/**
 * Mailketing webhook switches (Issue #1161, #1478). Pure.
 *
 * `EMAIL_WEBHOOK_ENABLED` is OFF by default: the callback route answers `404`
 * without reading anything (ADR-0151 section 5, "the endpoint exists only
 * behind a flag").
 *
 * ## Mode
 *
 * `strict` (default): every event is quarantined, nothing is applied.
 * `restrictive-only` (owner decision K19.3, 2026-11-24, narrowed 2026-12-01):
 * a bounce bound to a provider message id may only ADD an audited, reversible
 * suppression. An unsubscribe stays `pending` (as in `strict`) unless
 * `EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE` is exactly `true`.
 * `authenticated` is NOT admissible (K19.4: it waits for the vendor to offer a
 * verifiable signature, then a one-line ADR amendment): asking for it, or any
 * other value, resolves to `strict`. The fallback is always the safer mode.
 */
export function isEmailWebhookEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.EMAIL_WEBHOOK_ENABLED === "true";
}

export const EMAIL_WEBHOOK_MODES = ["strict", "restrictive-only"] as const;

export type EmailWebhookMode = (typeof EMAIL_WEBHOOK_MODES)[number];

/** `EMAIL_WEBHOOK_MODE`: exactly `restrictive-only` opts in; anything else is `strict`. */
export function resolveEmailWebhookMode(
  env: NodeJS.ProcessEnv = process.env
): EmailWebhookMode {
  return env.EMAIL_WEBHOOK_MODE === "restrictive-only"
    ? "restrictive-only"
    : "strict";
}

/**
 * `EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE` (owner decision, 2026-12-01): exactly `true`
 * lets `restrictive-only` also act on an unsubscribe by itself. Default OFF.
 * The unsubscribe payload carries no message id, so it binds only by recipient
 * (mailed in the last 30 days): whoever holds the callback URL can suppress any
 * such recipient of that tenant. Anything but the exact string is `false`.
 */
export function resolveEmailWebhookAutoUnsubscribe(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE === "true";
}

export const DEFAULT_EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR = 200;

/**
 * At most this many AUTOMATIC suppressions per tenant per trailing hour in
 * `restrictive-only` mode. Past it the event stays `pending` for an operator
 * (the `strict` behaviour), so a leaked callback URL cannot blank a tenant's
 * recipient list in one burst. `EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR`:
 * 1..10000, default 200; malformed = default.
 */
export function resolveEmailWebhookAutoSuppressPerHour(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR;

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR;
  }

  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 10_000
    ? parsed
    : DEFAULT_EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR;
}

export const DEFAULT_EMAIL_WEBHOOK_RATE_PER_MINUTE = 120;

/**
 * Accepted requests per minute per callback credential (after proof).
 * `EMAIL_WEBHOOK_RATE_PER_MINUTE`: 10..6000, default 120; malformed = default.
 */
export function resolveEmailWebhookRatePerMinute(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.EMAIL_WEBHOOK_RATE_PER_MINUTE;

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_EMAIL_WEBHOOK_RATE_PER_MINUTE;
  }

  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 10 && parsed <= 6000
    ? parsed
    : DEFAULT_EMAIL_WEBHOOK_RATE_PER_MINUTE;
}

/**
 * FAILED proofs per minute per client address before `429` (audit M-1 of PR
 * #1272). Every request is charged to this bucket BEFORE any database work and
 * the charge is refunded once the request verifies, so legitimate traffic from
 * Mailketing's shared addresses never fills it (one tenant cannot drown
 * another), while an address that keeps guessing is refused without a query.
 * The key is the resolved client address only, never a value the caller chose.
 */
export const EMAIL_WEBHOOK_DENIED_RATE_PER_MINUTE = 30;

export const DEFAULT_EMAIL_WEBHOOK_MAX_PENDING = 5000;

/**
 * At most this many PENDING (unreviewed) events per tenant (audit M-2 of PR
 * #1272). When the review queue is full, further bounces and unsubscribes are
 * NOT recorded (counted as `quota_exceeded`, logged at warning): the queue is a
 * human workload, and a flood must not bury the reports already waiting.
 * Nothing is lost that this mode would have acted on by itself, because strict
 * mode acts on nothing; operators clear the queue and the provider's own
 * dashboard still shows the events. `EMAIL_WEBHOOK_MAX_PENDING`: 100..100000.
 */
export function resolveEmailWebhookMaxPending(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.EMAIL_WEBHOOK_MAX_PENDING;

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_EMAIL_WEBHOOK_MAX_PENDING;
  }

  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 100_000
    ? parsed
    : DEFAULT_EMAIL_WEBHOOK_MAX_PENDING;
}
