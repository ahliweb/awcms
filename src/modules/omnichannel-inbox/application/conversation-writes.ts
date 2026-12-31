/**
 * The writes on a conversation row that both projectors share: the two built-in
 * channels (`conversation-projector.ts`) and the sources other modules own
 * (`source-event-projector.ts`).
 */
import {
  SETTLING_STATUSES,
  type ConversationStatus,
  type CustomerState
} from "../domain/inbox-constants";
import { computeDueAt } from "../domain/sla-calendar";
import { resolveSlaPolicy, type ScopeRef } from "./sla-policy-directory";

export async function accountScope(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string | null
): Promise<ScopeRef | null> {
  if (!accountId) return null;

  const rows = (await tx`
    SELECT business_scope_type, business_scope_id
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
  `) as {
    business_scope_type: string | null;
    business_scope_id: string | null;
  }[];
  const row = rows[0];

  return row?.business_scope_type && row.business_scope_id
    ? { type: row.business_scope_type, id: row.business_scope_id }
    : null;
}

export type ConversationLockRow = {
  id: string;
  status: ConversationStatus;
  customer_state: CustomerState;
  awaiting_since: Date | null;
  answered_through: Date | null;
  first_responded_at: Date | null;
  sla_breached_at: Date | null;
  business_scope_type: string | null;
  business_scope_id: string | null;
};

/**
 * Applies one customer-state fact by sequence. A state other than `active`
 * owes nothing: the wait and its due time are cleared, and a withdrawal closes
 * the conversation (it can no longer be answered at all). A withdrawal is
 * terminal, so it applies even when a newer consent change was applied first.
 */
export async function applyCustomerState(
  tx: Bun.SQL,
  tenantId: string,
  sourceKind: string,
  sourceRef: string,
  state: CustomerState,
  sequence: string
): Promise<boolean> {
  const owesNothing = state !== "active";
  const closes = state === "withdrawn";
  const rows = (await tx`
    UPDATE awcms_inbox_conversations
    SET customer_state = ${state},
        customer_state_sequence = ${sequence}::bigint,
        awaiting_since = CASE WHEN ${owesNothing}::boolean THEN NULL ELSE awaiting_since END,
        response_due_kind = CASE WHEN ${owesNothing}::boolean THEN NULL ELSE response_due_kind END,
        response_due_at = CASE WHEN ${owesNothing}::boolean THEN NULL ELSE response_due_at END,
        status = CASE WHEN ${closes}::boolean THEN 'closed' ELSE status END,
        answered_through = CASE WHEN ${closes}::boolean
          THEN GREATEST(COALESCE(answered_through, last_inbound_at), last_inbound_at)
          ELSE answered_through END,
        version = version + 1,
        updated_at = now()
    WHERE tenant_id = ${tenantId}
      AND source_kind = ${sourceKind}
      AND source_ref = ${sourceRef}
      AND (${closes}::boolean
           OR customer_state_sequence < ${sequence}::bigint)
      AND customer_state <> 'withdrawn'
    RETURNING id
  `) as { id: string }[];

  return rows.length > 0;
}

/** Starts (or moves earlier) the SLA wait for an unanswered inbound. */
export async function startWait(
  tx: Bun.SQL,
  tenantId: string,
  row: ConversationLockRow,
  receivedAt: Date
): Promise<void> {
  if (row.customer_state !== "active") return;

  if (row.answered_through && receivedAt <= row.answered_through) return;

  if (row.awaiting_since && row.awaiting_since <= receivedAt) return;

  const scope: ScopeRef | null =
    row.business_scope_type && row.business_scope_id
      ? { type: row.business_scope_type, id: row.business_scope_id }
      : null;
  const policy = await resolveSlaPolicy(tx, tenantId, scope);
  const dueKind = row.first_responded_at ? "next" : "first";
  const dueMs = policy
    ? computeDueAt(
        receivedAt.getTime(),
        dueKind === "first"
          ? policy.firstResponseMinutes
          : policy.nextResponseMinutes,
        policy.calendar
      )
    : null;
  const due = dueMs === null ? null : new Date(dueMs);
  const reopen = SETTLING_STATUSES.includes(row.status);

  await tx`
    UPDATE awcms_inbox_conversations
    SET awaiting_since = ${receivedAt},
        sla_policy_id = ${due ? policy!.id : null},
        response_due_kind = ${due ? dueKind : null},
        response_due_at = ${due},
        sla_breached_at = CASE WHEN ${row.awaiting_since === null}::boolean
          THEN NULL ELSE sla_breached_at END,
        status = CASE WHEN ${reopen}::boolean THEN 'open' ELSE status END,
        version = version + 1,
        updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${row.id}
  `;

  if (reopen) {
    await tx`
      INSERT INTO awcms_inbox_activity
        (tenant_id, conversation_id, kind, detail_code)
      VALUES (${tenantId}, ${row.id}, 'status_changed', 'open')
    `;
  }
}
