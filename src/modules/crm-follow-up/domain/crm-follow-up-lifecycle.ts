/**
 * Retention of closed follow-up tasks (Issue #1485, ADR-0159 open question O4).
 * Shared by the module descriptors (`../module.ts`), the purge
 * (`../application/crm-follow-up-retention-purge.ts`) and the database floors
 * (`sql/466`).
 *
 * ## The decision, and who made it
 *
 * The owner decided on 24 Nov 2026 (K19.8, in line with ADR-0153 O4): a closed
 * task and the notifications it settled are deleted after **12 months**. The
 * window is 365 days, which is also the database floor of `sql/466` and the
 * descriptors' `retentionMinDays`: the default and the minimum are the same
 * number, so a tenant (or a later change) may only keep MORE than the owner's
 * twelve months, never less. Lowering it needs a migration.
 *
 * ## What is NOT retained away
 *
 * Stop signals stay for as long as the lead exists: a stop must keep winning,
 * and deleting one would let a task be created for a lead that asked to be left
 * alone. Rules and rule revisions are the tenant's configuration. A task that
 * is open or escalated is live work and is never removed, however old.
 */

export const CRM_FOLLOW_UP_TASKS_LIFECYCLE_KEY = "crm_follow_up.tasks";
export const CRM_FOLLOW_UP_TASK_ACTIONS_LIFECYCLE_KEY =
  "crm_follow_up.task_actions";
export const CRM_FOLLOW_UP_NOTIFICATIONS_LIFECYCLE_KEY =
  "crm_follow_up.notifications";

/** Every key whose legal hold stops the purge: the three tables are ONE record of a task. */
export const CRM_FOLLOW_UP_LIFECYCLE_KEYS: readonly string[] = [
  CRM_FOLLOW_UP_TASKS_LIFECYCLE_KEY,
  CRM_FOLLOW_UP_TASK_ACTIONS_LIFECYCLE_KEY,
  CRM_FOLLOW_UP_NOTIFICATIONS_LIFECYCLE_KEY
];

export const CRM_FOLLOW_UP_RETENTION_MIN_DAYS = 365;
export const CRM_FOLLOW_UP_RETENTION_MAX_DAYS = 1825;
export const CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS = 365;

/** Closed tasks per pass. Each brings its actions (at most a handful plus one per owner change) and at most three notifications. */
export const CRM_FOLLOW_UP_PURGE_BATCH_LIMIT = 200;

/** The statuses after which nothing happens to a task on its own. */
export const CRM_FOLLOW_UP_CLOSED_STATUSES = [
  "completed",
  "cancelled"
] as const;

/** The window actually applied: clamped into the bounds, never below the database floor. */
export function clampCrmFollowUpRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS;

  return Math.min(
    CRM_FOLLOW_UP_RETENTION_MAX_DAYS,
    Math.max(CRM_FOLLOW_UP_RETENTION_MIN_DAYS, Math.floor(days))
  );
}
