/**
 * Stops the follow-up of a lead again in a restored database (ADR-0210, Issue
 * #2437), inside the caller's transaction, through the one stop write path. The
 * list carries only how far the stop reaches: a reply (tasks of rules) is
 * recorded as `reply_received`, every other stop as `manual`, both by the
 * operator who ran the replay.
 */
import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import { recordStopSignal } from "./task-engine";

export async function replayFollowUpStop(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  leadId: string,
  kind: "reply_received" | "manual",
  options: { occurredAt: Date; leads: Pick<CrmLeadPort, "readLeadState"> }
): Promise<"stopped" | "already" | "missing"> {
  if (!(await options.leads.readLeadState(tx, tenantId, leadId))) {
    return "missing";
  }

  // A stop that is not conditional and reaches as far is in force already. A
  // reply read from an event may stop nothing (it precedes the cadence), so the
  // database's own predicate decides for it, once the lead has a task.
  const [found] = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_crm_follow_up_stop_signals
      WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
        AND source <> 'inbound_event'
        AND (kind <> 'reply_received' OR ${kind} = 'reply_received')
    ) OR (
      ${kind} = 'reply_received'
      AND awcms_crm_follow_up_lead_has_rule_task(${tenantId}::uuid, ${leadId}::uuid)
      AND awcms_crm_follow_up_stop_applies(
            ${tenantId}::uuid, ${leadId}::uuid, false, NULL, 'rule')
    ) AS stopped
  `) as { stopped: boolean }[];

  if (found!.stopped) return "already";

  const result = await recordStopSignal(tx, tenantId, {
    leadId,
    kind,
    source: "staff",
    sourceEventId: null,
    recordedBy: actorTenantUserId,
    occurredAt: options.occurredAt
  });

  return result.replayed ? "already" : "stopped";
}
