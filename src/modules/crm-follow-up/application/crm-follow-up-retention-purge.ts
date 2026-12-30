/**
 * Retention for closed follow-up tasks (Issue #1485, ADR-0159 O4, owner decision
 * K19.8). The registered "delegated" adopter of the three `dataLifecycle`
 * descriptors in `../module.ts`, in the shape
 * `social-publishing/application/social-publishing-retention-purge.ts` uses:
 * bounded batches, legal-hold gated, self-auditing. Run by
 * `bun run crm-follow-up:retention:purge` as `awcms_worker`.
 *
 * ## Why delegated and not `generic`
 *
 * The generic purge works on one table at a time: it would fail on the foreign
 * keys of the actions and notifications, and keep the three tables for
 * different lengths of time. An OPEN task never goes because it is old.
 *
 * ## The unit is a whole CLOSED task
 *
 * A task is removed only when it is `completed` or `cancelled`, was closed more
 * than the window ago (by the database clock, `terminal_at`), and EVERY one of
 * its notifications is settled and was settled more than the window ago. Actions
 * go first, then notifications, then the task, in ONE transaction, so a pass
 * never leaves half a task. A task with a notification that is still pending, or
 * settled recently, waits whole for the next pass.
 *
 * The database enforces its own floor under this (`sql/466`): no role deletes a
 * row that is not closed/settled and older than 365 days, whatever this code
 * asks. A legal hold on ANY of the three descriptors stops the whole purge for
 * the tenant, because the three tables are one record.
 *
 * ## What it never touches
 *
 * Stop signals (a stop must keep winning), rules and revisions.
 *
 * ## A restricted person is skipped (Issue #2463, ADR-0203)
 *
 * A task is about a lead, and a lead may be linked to a person (ADR-0188). While
 * that person's request to restrict is `requested` or `applied`, the task stays
 * with its actions and notifications. The question is part of the statement that
 * picks the tasks, before its LIMIT, so when it cannot be answered nothing of
 * that tenant is removed. A lead without a link names no person.
 *
 * ## Known residual
 *
 * The `(rule, source event)` uniqueness lives on the task row. Once a closed
 * task is gone, a redelivery of the SAME lead event older than the window could
 * create a task again. Domain events are not redelivered after a year in
 * practice, and a stopped lead still gets none (the stop signal stays).
 *
 * Runs regardless of the follow-up switches: a deployment that switched the
 * module off still holds rows from when it was on.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS,
  CRM_FOLLOW_UP_LIFECYCLE_KEYS,
  CRM_FOLLOW_UP_PURGE_BATCH_LIMIT,
  clampCrmFollowUpRetentionDays
} from "../domain/crm-follow-up-lifecycle";
import { CRM_FOLLOW_UP_MODULE_KEY } from "../domain/crm-follow-up-constants";

export type PurgeCrmFollowUpOptions = {
  /** Clamped into 365..1825; defaults to 365 (twelve months, K19.8). */
  retentionDays?: number;
  /** Tasks per pass. */
  batchLimit?: number;
  correlationId?: string;
};

export type PurgeCrmFollowUpResult = {
  purgedTasks: number;
  purgedActions: number;
  purgedNotifications: number;
  /** A legal hold on one of the three descriptors stopped the pass. */
  held: boolean;
};

export async function purgeCrmFollowUp(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeCrmFollowUpOptions = {}
): Promise<PurgeCrmFollowUpResult> {
  const batchLimit = Math.max(
    1,
    Math.min(
      options.batchLimit ?? CRM_FOLLOW_UP_PURGE_BATCH_LIMIT,
      CRM_FOLLOW_UP_PURGE_BATCH_LIMIT
    )
  );
  const retentionDays = clampCrmFollowUpRetentionDays(
    options.retentionDays ?? CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS
  );

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const result: PurgeCrmFollowUpResult = {
        purgedTasks: 0,
        purgedActions: 0,
        purgedNotifications: 0,
        held: false
      };

      // The window is measured on the DATABASE clock, the same one that stamps
      // `terminal_at` and that the floors compare against: an application clock
      // (skewed, or mocked) must not decide what is old enough to delete, and a
      // millisecond `Date` bound against a microsecond stamp would misplace the
      // boundary row.
      const cutoffSql = tx`(transaction_timestamp() - make_interval(days => ${retentionDays}))`;
      const cutoffRows = (await tx`SELECT ${cutoffSql} AS cutoff`) as {
        cutoff: Date;
      }[];
      const cutoffIso = new Date(cutoffRows[0]!.cutoff).toISOString();

      for (const key of CRM_FOLLOW_UP_LIFECYCLE_KEYS) {
        if (await legalHoldGuard.isDescriptorHeld(tx, tenantId, key)) {
          result.held = true;

          return result;
        }
      }

      // Lock the candidate tasks so a concurrent write (a dispatcher settling a
      // notification of one) either lands first, and the re-check below drops
      // the task, or waits for this transaction. SKIP LOCKED: a task held by a
      // live transaction is not history yet. A closed task is frozen, so the
      // lock only ever protects its notifications' settlement.
      const candidates = (await tx`
        SELECT t.id
        FROM awcms_crm_follow_up_tasks t
        WHERE t.tenant_id = ${tenantId}
          AND t.status IN ('completed', 'cancelled')
          AND t.terminal_at < ${cutoffSql}
          AND NOT EXISTS (
            SELECT 1 FROM awcms_crm_follow_up_notifications n
            WHERE n.tenant_id = t.tenant_id AND n.task_id = t.id
              AND (n.status = 'pending'
                   OR n.terminal_at IS NULL OR n.terminal_at >= ${cutoffSql})
          )
          AND NOT EXISTS (
            SELECT 1 FROM awcms_profile_entity_links k
            JOIN awcms_processing_restrictions pr
              ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
            WHERE k.tenant_id = t.tenant_id
              AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
              AND k.entity_id = t.lead_id
              AND pr.status IN ('requested', 'applied')
          )
        ORDER BY t.terminal_at ASC, t.id ASC
        LIMIT ${batchLimit}
        FOR UPDATE OF t SKIP LOCKED
      `) as { id: string }[];

      if (candidates.length === 0) return result;

      const taskIds = candidates.map((row) => row.id);

      // The notifications of those tasks, locked, then re-checked: any that
      // turned pending (it cannot, a settled one is frozen) or is recent keeps
      // its task whole.
      const stillBlocked = (await tx`
        SELECT DISTINCT n.task_id
        FROM awcms_crm_follow_up_notifications n
        WHERE n.tenant_id = ${tenantId}
          AND n.task_id = ANY(${tx.array(taskIds, "uuid")})
          AND (n.status = 'pending'
               OR n.terminal_at IS NULL OR n.terminal_at >= ${cutoffSql})
      `) as { task_id: string }[];
      const blocked = new Set(stillBlocked.map((row) => row.task_id));
      const units = taskIds.filter((id) => !blocked.has(id));

      if (units.length === 0) return result;

      const actions = (await tx`
        DELETE FROM awcms_crm_follow_up_task_actions
        WHERE tenant_id = ${tenantId}
          AND task_id = ANY(${tx.array(units, "uuid")})
        RETURNING id
      `) as { id: string }[];

      result.purgedActions = actions.length;

      const notifications = (await tx`
        DELETE FROM awcms_crm_follow_up_notifications
        WHERE tenant_id = ${tenantId}
          AND task_id = ANY(${tx.array(units, "uuid")})
        RETURNING id
      `) as { id: string }[];

      result.purgedNotifications = notifications.length;

      const tasks = (await tx`
        DELETE FROM awcms_crm_follow_up_tasks
        WHERE tenant_id = ${tenantId}
          AND id = ANY(${tx.array(units, "uuid")})
        RETURNING id
      `) as { id: string }[];

      result.purgedTasks = tasks.length;

      const total =
        result.purgedTasks + result.purgedActions + result.purgedNotifications;

      if (total > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
          action: "purge",
          resourceType: "crm_follow_up_task",
          severity: "warning",
          message: `Purged ${result.purgedTasks} closed follow-up task(s) past retention, with their actions and notifications.`,
          // Counts and the cutoff only: never a title, a lead id or a person.
          attributes: {
            purgedTasks: result.purgedTasks,
            purgedActions: result.purgedActions,
            purgedNotifications: result.purgedNotifications,
            retentionDays,
            cutoffIso
          },
          correlationId: options.correlationId
        });
      }

      return result;
    },
    { workClass: "maintenance" }
  );
}
