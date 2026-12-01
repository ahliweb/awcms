/**
 * The daily summary of UNASSIGNED SLA breaches (Issue #1164, ADR-0160 K19.12).
 *
 * `stampBreaches` tells only a breached conversation's ASSIGNEE; a conversation
 * nobody holds would breach in silence. Once per tenant per UTC day, this
 * tells the people who may assign (`conversations.assign` on a tenant-wide
 * grant) how many conversations are breached, unassigned and still owed.
 *
 * - **Visibility is permission + scope (K19.11).** Each recipient is told the
 *   count within the scopes THEY cover, decided by `assigneeEligibility` (the
 *   same confinement rules as assignment and the list, parameterised on the
 *   key). An unconfined holder sees every conversation, including a
 *   tenant-wide one; a confined holder never sees a tenant-wide one. A holder
 *   whose count is zero is told nothing.
 * - **Counts only.** The notice carries one number. No conversation id, no
 *   customer reference, no scope name.
 * - **Idempotent per tenant per UTC day.** `awcms_inbox_sla_summaries` has one
 *   row per (tenant, day), inserted in the SAME transaction as the e-mail
 *   outbox rows: a failure rolls both back and the next run retries; a second
 *   run (or a concurrent one, blocked on the unique key) sends nothing.
 * - **E-mail through the outbox**, via the `workflow_notification` port. A
 *   tenant without the template queues nothing, silently; the day is still
 *   recorded (it is the tenant's opt-in, retried tomorrow).
 * - **One tenant, one transaction.** The caller isolates failures per tenant.
 *
 * Bounded: at most `SUMMARY_SCOPE_GROUP_BATCH` scope groups and
 * `SUMMARY_RECIPIENT_BATCH` recipients per day; a truncated day says so in its
 * audit event rather than undercounting silently.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { tenantWidePermissionHolders } from "../../identity-access/application/auth-context";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { BusinessScopeHierarchyPort } from "../../_shared/ports/business-scope-hierarchy-port";
import type { WorkflowNotificationPort } from "../../_shared/ports/workflow-notification-port";
import {
  OMNICHANNEL_INBOX_MODULE_KEY,
  SLA_UNASSIGNED_SUMMARY_TEMPLATE_KEY,
  SUMMARY_RECIPIENT_BATCH,
  SUMMARY_RECIPIENT_PERMISSION_KEY,
  SUMMARY_RETENTION_DAYS,
  SUMMARY_SCOPE_GROUP_BATCH,
  SUMMARY_SEND_HOUR_UTC
} from "../domain/inbox-constants";
import { assigneeEligibility } from "./assignee-eligibility";

export type SummaryTenantResult =
  | "not_due"
  | "already_sent"
  | {
      unassignedBreached: number;
      recipients: number;
      queued: number;
      truncated: boolean;
    };

/** The UTC calendar day a run at `now` belongs to, `YYYY-MM-DD`. */
export function summaryDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Whether the daily summary may be produced at `now` (the first run at or after the send hour, UTC). */
export function isSummaryDue(now: Date): boolean {
  return now.getUTCHours() >= SUMMARY_SEND_HOUR_UTC;
}

type ScopeGroup = {
  type: string | null;
  id: string | null;
  total: number;
};

/**
 * Breached, unassigned conversations still owed a reply, grouped by scope.
 * Settled and withdrawn conversations owe nothing; `response_due_at` is cleared
 * once answered, so it also excludes a breach that was answered.
 */
export async function unassignedBreachedByScope(
  tx: Bun.SQL,
  tenantId: string,
  now: Date
): Promise<{ groups: ScopeGroup[]; truncated: boolean }> {
  const rows = (await tx`
    SELECT business_scope_type AS type, business_scope_id::text AS id,
           count(*)::int AS total
    FROM awcms_inbox_conversations
    WHERE tenant_id = ${tenantId}
      AND assignee_tenant_user_id IS NULL
      AND status IN ('open', 'pending')
      AND customer_state <> 'withdrawn'
      AND response_due_at IS NOT NULL
      AND (sla_breached_at IS NOT NULL OR response_due_at <= ${now})
    GROUP BY 1, 2
    ORDER BY total DESC, 1, 2
    LIMIT ${SUMMARY_SCOPE_GROUP_BATCH + 1}
  `) as ScopeGroup[];

  return {
    groups: rows.slice(0, SUMMARY_SCOPE_GROUP_BATCH),
    truncated: rows.length > SUMMARY_SCOPE_GROUP_BATCH
  };
}

/** Per recipient: the unassigned breached count within the scopes they cover. */
export async function summaryCountsByRecipient(
  tx: Bun.SQL,
  tenantId: string,
  groups: ScopeGroup[],
  now: Date,
  hierarchy: BusinessScopeHierarchyPort
): Promise<{ counts: Map<string, number>; truncated: boolean }> {
  const holders = (await tx`
    SELECT u.id
    FROM awcms_tenant_users u
    WHERE u.tenant_id = ${tenantId}
      AND u.status = 'active'
      AND u.id IN (${tenantWidePermissionHolders(tx, tenantId, SUMMARY_RECIPIENT_PERMISSION_KEY)})
    ORDER BY u.id
    LIMIT ${SUMMARY_RECIPIENT_BATCH + 1}
  `) as { id: string }[];
  const counts = new Map<string, number>();
  const everything = groups.reduce((sum, group) => sum + group.total, 0);

  for (const holder of holders.slice(0, SUMMARY_RECIPIENT_BATCH)) {
    // A null scope is eligible only for somebody who is not scope-confined, so
    // this one probe separates "sees everything" from "sees only their scopes".
    const unconfined = await assigneeEligibility(
      tx,
      tenantId,
      holder.id,
      null,
      now,
      hierarchy,
      SUMMARY_RECIPIENT_PERMISSION_KEY
    );

    if (unconfined.eligible) {
      counts.set(holder.id, everything);
      continue;
    }

    if (unconfined.reason !== "scope_confined") continue;

    let covered = 0;

    for (const group of groups) {
      if (!group.type || !group.id) continue;

      const eligibility = await assigneeEligibility(
        tx,
        tenantId,
        holder.id,
        { type: group.type, id: group.id },
        now,
        hierarchy,
        SUMMARY_RECIPIENT_PERMISSION_KEY
      );

      if (eligibility.eligible) covered += group.total;
    }

    if (covered > 0) counts.set(holder.id, covered);
  }

  return { counts, truncated: holders.length > SUMMARY_RECIPIENT_BATCH };
}

export async function runSlaDailySummaryForTenant(
  sql: Bun.SQL,
  tenantId: string,
  deps: {
    hierarchy: BusinessScopeHierarchyPort;
    notifier: WorkflowNotificationPort;
  },
  options: { now?: Date; correlationId: string }
): Promise<SummaryTenantResult> {
  const now = options.now ?? new Date();

  if (!isSummaryDue(now)) return "not_due";

  const day = summaryDay(now);

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      // One transaction per (tenant, day) at a time: a concurrent run waits
      // here, and then finds the day recorded and sends nothing.
      await tx`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${`inbox_sla_summary:${tenantId}:${day}`}, 0)
        )
      `;

      const done = (await tx`
        SELECT 1 FROM awcms_inbox_sla_summaries
        WHERE tenant_id = ${tenantId} AND summary_date = ${day}::date
      `) as unknown[];

      if (done.length > 0) return "already_sent" as const;

      const { groups, truncated: groupsTruncated } =
        await unassignedBreachedByScope(tx, tenantId, now);
      const { counts, truncated: recipientsTruncated } =
        groups.length > 0
          ? await summaryCountsByRecipient(
              tx,
              tenantId,
              groups,
              now,
              deps.hierarchy
            )
          : { counts: new Map<string, number>(), truncated: false };
      const total = groups.reduce((sum, group) => sum + group.total, 0);

      // One notice per distinct count: the port takes one set of variables.
      const byCount = new Map<number, string[]>();

      for (const [recipient, count] of counts) {
        byCount.set(count, [...(byCount.get(count) ?? []), recipient]);
      }

      let queued = 0;

      for (const [count, recipients] of byCount) {
        const outcome = await deps.notifier.enqueueNotification(tx, {
          tenantId,
          templateKey: SLA_UNASSIGNED_SUMMARY_TEMPLATE_KEY,
          recipientTenantUserIds: recipients,
          // A count only: no conversation or customer reference.
          variables: { unassignedBreachedCount: String(count) },
          correlationId: options.correlationId
        });

        queued += outcome.queued;
      }

      // The unique key is the backstop behind the lock.
      await tx`
        INSERT INTO awcms_inbox_sla_summaries
          (tenant_id, summary_date, unassigned_breached, recipients, queued)
        VALUES (${tenantId}, ${day}::date, ${total}, ${counts.size}, ${queued})
      `;
      // Aged days leave with the next run (bounded by the day key's index).
      await tx`
        DELETE FROM awcms_inbox_sla_summaries
        WHERE tenant_id = ${tenantId}
          AND created_at < ${new Date(now.getTime() - SUMMARY_RETENTION_DAYS * 86_400_000)}
      `;

      if (total > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
          action: "sla_summary.produced",
          resourceType: "inbox_sla_summary",
          severity: "info",
          message: "Daily summary of unassigned SLA breaches produced.",
          // Counts and a flag only: never a customer identifier or text.
          attributes: {
            day,
            unassignedBreached: total,
            recipients: counts.size,
            queued,
            truncated: groupsTruncated || recipientsTruncated
          },
          correlationId: options.correlationId
        });
      }

      return {
        unassignedBreached: total,
        recipients: counts.size,
        queued,
        truncated: groupsTruncated || recipientsTruncated
      };
    },
    { workClass: "maintenance" }
  );
}
