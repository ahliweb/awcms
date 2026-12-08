/**
 * The two retention windows of an `awcms_visitor_sessions` row (Issue #1686,
 * owner decision K19 of 6 December 2026, class "Telemetri": anonymise the hashes
 * and the address after 90 days, delete after 13 months, keep the rollups).
 *
 * Pure. The numbers live HERE once, and three things must agree with them:
 *
 *   - the `visitor_analytics.visitor_sessions` `dataLifecycle` descriptor in
 *     `module.ts` (`retentionMinDays`, `defaultRetentionDays`,
 *     `retentionMaxDays`), which the registry gate validates;
 *   - `application/retention-purge.ts`, which applies the windows;
 *   - `sql/610`, whose worker guard trigger and RESTRICTIVE DELETE policy
 *     hard-code 90 and 395 days and bind `awcms_worker` whatever this file says.
 *
 * `tests/visitor-analytics-session-retention.test.ts` reads the descriptor and
 * the migration text against these constants, so the three cannot drift
 * silently.
 *
 * Why a clamp and not a refusal: an operator who sets
 * `VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS=30` is asking for MORE
 * privacy than the owner decided, but the database floor would refuse the
 * worker's UPDATE with a constraint error every pass. Holding the value to the
 * floor here turns that into the stated behaviour (90 days) rather than a job
 * that fails every night.
 */
export const SESSION_ANONYMIZE_MIN_DAYS = 90;
/** 13 months, in days. The owner's number, and the worker's DELETE floor. */
export const SESSION_RETENTION_MIN_DAYS = 395;
export const SESSION_RETENTION_MAX_DAYS = 730;

/** `visitor_key_hash` is NOT NULL, so an anonymised row carries this prefix plus a per-row uuid instead of a NULL. Real values are `sha256:<hex>` and can never start with it. */
export const ANONYMIZED_VISITOR_KEY_PREFIX = "anonymized:";

export type SessionRetentionWindows = {
  anonymizeAfterDays: number;
  deleteAfterDays: number;
};

/** NaN or an infinity (a caller that bypassed the env resolver) falls to the floor, never through it. */
function wholeDays(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function resolveSessionRetentionWindows(config: {
  sessionAnonymizeAfterDays: number;
  sessionRetentionDays: number;
}): SessionRetentionWindows {
  const deleteAfterDays = Math.min(
    SESSION_RETENTION_MAX_DAYS,
    Math.max(
      SESSION_RETENTION_MIN_DAYS,
      wholeDays(config.sessionRetentionDays, SESSION_RETENTION_MIN_DAYS)
    )
  );
  // A row must be anonymised before it is deleted, never after: the anonymise
  // window can be lengthened up to the delete window, not past it.
  const anonymizeAfterDays = Math.min(
    deleteAfterDays,
    Math.max(
      SESSION_ANONYMIZE_MIN_DAYS,
      wholeDays(config.sessionAnonymizeAfterDays, SESSION_ANONYMIZE_MIN_DAYS)
    )
  );

  return { anonymizeAfterDays, deleteAfterDays };
}

/**
 * Issue #1767 (audit of #1764, MEDIUM-1 and LOW-3). `awcms_visit_events` carries
 * `ip_hash`, `user_agent_hash`, `identity_id`, geo and the link to its session
 * (`visitor_session_id`), so the events are the same class of data the session
 * anonymise window protects. Before this, `EVENT_RETENTION_DAYS=730` kept that
 * data two years while the session it points to was anonymised at 90 days (and
 * a session that still has events is never deleted at 395, only anonymised).
 *
 * The rule: the event window and the raw-detail window (`ip_address`, login
 * snapshot on the session) must not outlive the EFFECTIVE anonymise window,
 * the one `resolveSessionRetentionWindows` returns (90 by default, up to the
 * operator's own longer value, itself capped by the delete window). The bounds
 * are therefore not constants: they follow `SESSION_ANONYMIZE_AFTER_DAYS`.
 *
 * Two layers, same numbers:
 *
 *   - `eventRetentionBoundProblems` is what `config:validate` calls, so a value
 *     out of range is refused when the environment is checked, with a message
 *     that names the bound, instead of nightly in SQL;
 *   - `resolveEventRetentionWindows` is the defensive clamp the purge applies
 *     whatever reached it, so an absurd number (3000000 days) never gets to
 *     `make_interval` and "timestamp out of range" never rolls back every
 *     tenant's pass every night. NaN, an infinity or a value below one day fall
 *     to the bound, never past it.
 */
export type EventRetentionWindows = {
  eventRetentionDays: number;
  rawDetailRetentionDays: number;
};

export function resolveEventRetentionWindows(config: {
  eventRetentionDays: number;
  rawDetailRetentionDays: number;
  sessionAnonymizeAfterDays: number;
  sessionRetentionDays: number;
}): EventRetentionWindows {
  const { anonymizeAfterDays } = resolveSessionRetentionWindows(config);
  const bounded = (value: number): number =>
    Math.min(
      anonymizeAfterDays,
      Math.max(1, wholeDays(value, anonymizeAfterDays))
    );

  return {
    eventRetentionDays: bounded(config.eventRetentionDays),
    rawDetailRetentionDays: bounded(config.rawDetailRetentionDays)
  };
}

/** The effective anonymise window for the values given (what both layers above compare against). */
export function effectiveAnonymizeAfterDays(config: {
  sessionAnonymizeAfterDays: number;
  sessionRetentionDays: number;
}): number {
  return resolveSessionRetentionWindows(config).anonymizeAfterDays;
}

/**
 * Problems (Indonesian, like every other `validateEnv` message) for an event or
 * raw-detail window above the effective anonymise window. Empty when fine.
 * Values that are not whole positive numbers are left to the per-variable rule.
 */
export function eventRetentionBoundProblems(config: {
  eventRetentionDays: number | undefined;
  rawDetailRetentionDays: number | undefined;
  sessionAnonymizeAfterDays: number;
  sessionRetentionDays: number;
}): string[] {
  const bound = effectiveAnonymizeAfterDays(config);
  const problems: string[] = [];
  const checks: [string, number | undefined][] = [
    ["VISITOR_ANALYTICS_EVENT_RETENTION_DAYS", config.eventRetentionDays],
    [
      "VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS",
      config.rawDetailRetentionDays
    ]
  ];

  for (const [name, value] of checks) {
    if (value !== undefined && value > bound) {
      problems.push(
        `${name} harus <= ${bound} hari (jendela anonimisasi sesi efektif, VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS; bawaan 90), dapat ${value}: event dan detail mentah membawa hash IP/user-agent dan tautan sesi, tidak boleh lebih lama dari jendela anonimisasi (keputusan pemilik #1397, kelas Telemetri).`
      );
    }
  }

  return problems;
}
