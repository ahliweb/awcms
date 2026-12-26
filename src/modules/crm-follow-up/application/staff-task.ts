/**
 * A follow-up task that a member of staff makes (Issue #2337, ADR-0159 addendum
 * of 26 December 2026): "call back on Tuesday", agreed with a lead that already
 * replied.
 *
 * It has no rule, no trigger and no escalation, so the order between a stop and
 * the start of a cadence is not asked. What refuses it, in this order:
 *
 *   lead_closed        the lead is merged, anonymized, converted, lost or
 *                      disqualified, or was: a recorded stop is permanent, so a
 *                      lead that was reopened stays refused;
 *   consent_withdrawn  an opt-out of a linked contact is in force, or staff
 *                      recorded a withdrawal or a block;
 *   stopped            staff stopped the follow-up of this lead.
 *
 * A reply refuses nothing here. The reasons are decided under the per-lead lock
 * every stop takes, so a stop and a creation never interleave. A consent ledger
 * does not take that lock; the insert guard of `sql/1023` asks it again, and its
 * refusal is answered as the same outcome.
 *
 * The title is free text about a person. It is written to the task and to no
 * other place: not to an event, an audit row, a log, a mail or an answer.
 */
import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import {
  isEligibleStaffMember,
  type EligibleStaffScope
} from "../../identity-access/application/eligible-staff-directory";
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import {
  CRM_FOLLOW_UP_MODULE_KEY,
  MAX_LIVE_STAFF_TASKS_PER_LEAD,
  TASKS_ACTIVITY_CODE,
  type StaffTaskRefusal
} from "../domain/crm-follow-up-constants";
import {
  appendAction,
  contactConsentHolds,
  leadStopApplies,
  lockLead,
  scheduleNotification
} from "./task-engine";

type Sql = Bun.SQL;

/**
 * What the assignee must hold, the caller included: `read` to open the task and
 * its mail (`sql/768` suppresses a notice without it), `update` to close it.
 */
const ASSIGNEE_PERMISSION_KEYS = ["read", "update"].map(
  (action) => `${CRM_FOLLOW_UP_MODULE_KEY}.${TASKS_ACTIVITY_CODE}.${action}`
);

const CLOSED_CATEGORIES: readonly string[] = [
  "converted",
  "lost",
  "disqualified"
];

export type StaffTaskInput = {
  title: string;
  dueAt: Date;
  assigneeTenantUserId: string;
};

export type StaffTaskDeps = {
  leadPort: Pick<CrmLeadPort, "readLeadState">;
  /** The business scope the assignee must cover (`CrmLeadScopePort`). */
  eligibilityScope: (pipelineId: string) => Promise<EligibleStaffScope | null>;
};

export type StaffTaskOutcome =
  | {
      outcome: "created";
      task: {
        id: string;
        dueAt: Date;
        assigneeTenantUserId: string;
        version: number;
      };
    }
  | { outcome: "not_found" }
  | { outcome: "refused"; reason: StaffTaskRefusal }
  | { outcome: "assignee_not_eligible" }
  | { outcome: "limit_reached"; limit: number };

async function recordedStops(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<{ kind: string; source: string }[]> {
  return (await tx`
    SELECT DISTINCT kind, source FROM awcms_crm_follow_up_stop_signals
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
  `) as { kind: string; source: string }[];
}

async function refusalOf(
  tx: Sql,
  tenantId: string,
  lead: { leadId: string; status: string; stageCategory: string }
): Promise<StaffTaskRefusal | null> {
  const stops = await recordedStops(tx, tenantId, lead.leadId);

  if (
    lead.status !== "open" ||
    CLOSED_CATEGORIES.includes(lead.stageCategory) ||
    stops.some((stop) => ["converted", "lost", "merged"].includes(stop.kind))
  ) {
    return "lead_closed";
  }

  if (
    (await contactConsentHolds(tx, tenantId, lead.leadId)) ||
    // An inbound one counts while the opt-out is in force, which is asked above.
    stops.some(
      (stop) =>
        stop.source === "staff" &&
        ["consent_withdrawn", "sender_blocked"].includes(stop.kind)
    )
  ) {
    return "consent_withdrawn";
  }

  return (await leadStopApplies(tx, tenantId, lead.leadId, null, "staff"))
    ? "stopped"
    : null;
}

/** The refusal behind an error of the insert guard, or null for any other error. */
function guardRefusal(error: unknown): StaffTaskRefusal | null {
  const { errno, message } = error as { errno?: unknown; message?: unknown };

  if (String(errno) !== "23514") return null;
  if (String(message).includes("CRM_FOLLOW_UP_CONSENT_HOLD")) {
    return "consent_withdrawn";
  }

  return String(message).includes("CRM_FOLLOW_UP_LEAD_STOPPED")
    ? "stopped"
    : null;
}

/**
 * Creates the task, its history row and its notices in the CALLER's tenant
 * transaction. It performs no access check on the caller and writes no audit row:
 * the route does both.
 */
export async function createStaffTask(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: string,
  leadId: string,
  input: StaffTaskInput,
  deps: StaffTaskDeps,
  now: Date = new Date()
): Promise<StaffTaskOutcome> {
  await lockLead(tx, tenantId, leadId);

  const lead = await deps.leadPort.readLeadState(tx, tenantId, leadId);

  if (!lead) return { outcome: "not_found" };

  const refusal = await refusalOf(tx, tenantId, lead);

  if (refusal) return { outcome: "refused", reason: refusal };

  const scope = await deps.eligibilityScope(lead.pipelineId);

  for (const permissionKey of ASSIGNEE_PERMISSION_KEYS) {
    if (
      !(await isEligibleStaffMember(
        tx,
        tenantId,
        input.assigneeTenantUserId,
        { permissionKey, scope },
        now,
        officeScopeHierarchyPortAdapter
      ))
    ) {
      return { outcome: "assignee_not_eligible" };
    }
  }

  const live = (await tx`
    SELECT count(*)::int AS n FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND source = 'staff' AND status IN ('open', 'escalated')
  `) as { n: number }[];

  if (Number(live[0]?.n ?? 0) >= MAX_LIVE_STAFF_TASKS_PER_LEAD) {
    return { outcome: "limit_reached", limit: MAX_LIVE_STAFF_TASKS_PER_LEAD };
  }

  let task: { id: string; version: number };

  try {
    // A savepoint: a refusal of the insert guard must leave the caller's
    // transaction usable.
    const rows = (await tx.savepoint(
      (savepoint) => savepoint`
        INSERT INTO awcms_crm_follow_up_tasks
          (tenant_id, lead_id, source, title, assignee_mode,
           assignee_tenant_user_id, created_by, due_at)
        VALUES (${tenantId}, ${leadId}, 'staff', ${input.title}, 'fixed_user',
                ${input.assigneeTenantUserId}, ${actor}, ${input.dueAt})
        RETURNING id, version
      `
    )) as { id: string; version: number }[];

    task = rows[0]!;
  } catch (error) {
    const reason = guardRefusal(error);

    if (!reason) throw error;

    return { outcome: "refused", reason };
  }

  await appendAction(tx, tenantId, {
    taskId: task.id,
    action: "created",
    fromStatus: null,
    toStatus: "open",
    actor,
    assignee: input.assigneeTenantUserId,
    reason: "staff_created"
  });

  // Whoever makes a task for themselves knows about it.
  if (input.assigneeTenantUserId !== actor) {
    await scheduleNotification(tx, tenantId, {
      taskId: task.id,
      kind: "assigned",
      recipient: input.assigneeTenantUserId,
      scheduledAt: now
    });
  }

  await scheduleNotification(tx, tenantId, {
    taskId: task.id,
    kind: "due",
    recipient: input.assigneeTenantUserId,
    scheduledAt: input.dueAt
  });

  return {
    outcome: "created",
    task: {
      id: task.id,
      dueAt: input.dueAt,
      assigneeTenantUserId: input.assigneeTenantUserId,
      version: Number(task.version)
    }
  };
}
