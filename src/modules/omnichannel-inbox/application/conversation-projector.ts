/**
 * The conversation projection (Issue #1164, ADR-0160 section 2): turns the
 * verified Telegram and website envelopes into conversation rows (the neutral
 * events of other modules go to `source-event-projector.ts`), idempotently
 * BY VALUE, so a redelivered event, a replay and a rebuild all converge on the
 * same row.
 *
 * - first/last inbound times are LEAST/GREATEST of what was seen;
 * - an inbound counts as UNANSWERED only if it was received after
 *   `answered_through` (the latest response or settle), so an old event can
 *   never reopen settled work, and starting an SLA clock happens once;
 * - a customer-state change applies only if its `event_sequence` is newer than
 *   the one that set the current state, and `withdrawn` is terminal (sql/384).
 *
 * A customer-state event may be delivered before the conversation exists (a
 * `/stop` racing the first message to a different consumer pass). It is not
 * dropped: when a conversation is CREATED, the aggregate's customer-state
 * events already in the log are applied to it, newest last. So the answer
 * never depends on delivery order, and a withdrawal is never lost.
 *
 * Staff work state (status, assignee, responses, tags) is never written here,
 * except that an unanswered inbound REOPENS a resolved/closed conversation.
 */
import { isInboxSourceEventType } from "../../_shared/inbox-source-contract";
import { readEnvelope, type EnvelopeFact } from "../domain/envelope-reader";
import {
  CUSTOMER_STATE_EVENT_TYPES,
  DEFAULT_REBUILD_WINDOW_DAYS,
  PROJECTED_EVENT_TYPES,
  REBUILD_BATCH_LIMIT,
  TELEGRAM_CONTACT_AGGREGATE_TYPE,
  WEBSITE_SUBMISSION_AGGREGATE_TYPE,
  type SourceKind
} from "../domain/inbox-constants";
import {
  accountScope,
  applyCustomerState,
  startWait,
  type ConversationLockRow
} from "./conversation-writes";
import { applicableCustomerStateEvent } from "./customer-state-events";
import { projectSourceEvent } from "./source-event-projector";

export type ProjectableEvent = {
  id: string;
  eventType: string;
  payload: Record<string, unknown>;
  /** When known (a rebuild reads it); otherwise looked up by id. */
  eventSequence?: bigint | number | string;
};

export type ProjectionOutcome =
  | "ignored"
  | "created"
  | "updated"
  | "state_applied"
  | "state_unchanged"
  | "reply_applied"
  | "reply_unchanged"
  | "no_conversation";

function aggregateTypeOf(kind: SourceKind): string {
  return kind === "telegram"
    ? TELEGRAM_CONTACT_AGGREGATE_TYPE
    : WEBSITE_SUBMISSION_AGGREGATE_TYPE;
}

async function sequenceOf(
  tx: Bun.SQL,
  tenantId: string,
  event: ProjectableEvent
): Promise<string> {
  if (event.eventSequence !== undefined) return String(event.eventSequence);

  const rows = (await tx`
    SELECT event_sequence::text AS seq FROM awcms_domain_events
    WHERE tenant_id = ${tenantId} AND id = ${event.id}
  `) as { seq: string }[];

  // An event the log does not hold cannot order anything: treat it as the
  // oldest possible, so it can never override a recorded state.
  return rows[0]?.seq ?? "0";
}

/**
 * The customer-state events of this aggregate already in the log, NEWEST first
 * (#1275 audit, L-4): the newest readable one is applied and every older one is
 * then a no-op by sequence, so the bound can only ever drop history that would
 * not have changed the answer.
 */
async function applyRecordedCustomerStates(
  tx: Bun.SQL,
  tenantId: string,
  sourceKind: SourceKind,
  sourceRef: string
): Promise<void> {
  // Only events that CAN change the state (#1275 re-audit, N-2): 200 newer
  // marketing-consent events would otherwise fill the bound and hide the
  // support opt-out behind them.
  const events = (await tx`
    SELECT e.event_type, e.payload, e.event_sequence::text AS seq
    FROM awcms_domain_events e
    WHERE e.tenant_id = ${tenantId}
      AND e.aggregate_type = ${aggregateTypeOf(sourceKind)}
      AND e.aggregate_id = ${sourceRef}
      AND e.event_type = ANY(${tx.array([...CUSTOMER_STATE_EVENT_TYPES], "text")})
      AND ${applicableCustomerStateEvent(tx)}
    ORDER BY e.event_sequence DESC
    LIMIT 200
  `) as {
    event_type: string;
    payload: Record<string, unknown>;
    seq: string;
  }[];

  for (const event of events) {
    const fact = readEnvelope(event.event_type, event.payload);

    if (fact?.kind === "customer_state" && fact.sourceRef === sourceRef) {
      await applyCustomerState(
        tx,
        tenantId,
        sourceKind,
        sourceRef,
        fact.state,
        event.seq
      );
    }
  }
}

async function projectInbound(
  tx: Bun.SQL,
  tenantId: string,
  fact: Extract<EnvelopeFact, { kind: "inbound" }>
): Promise<ProjectionOutcome> {
  const scope = await accountScope(tx, tenantId, fact.channelAccountId);
  const scopeType = scope?.type ?? null;
  const scopeId = scope?.id ?? null;
  // Two statements, not `ON CONFLICT DO UPDATE ... RETURNING (xmax = 0)`: the
  // dispatcher runs this as awcms_worker, whose SELECT is column-level, and a
  // system column such as `xmax` needs a TABLE-level SELECT (#1275 audit, H-1).
  // A concurrent insert of the same key makes DO NOTHING wait for it, so the
  // UPDATE below always finds the row.
  const inserted = (await tx`
    INSERT INTO awcms_inbox_conversations
      (tenant_id, source_kind, source_ref, channel_account_id,
       business_scope_type, business_scope_id, first_inbound_at, last_inbound_at)
    VALUES (${tenantId}, ${fact.sourceKind}, ${fact.sourceRef},
            ${fact.channelAccountId}, ${scopeType}, ${scopeId},
            ${fact.receivedAt}, ${fact.receivedAt})
    ON CONFLICT (tenant_id, source_kind, source_ref) DO NOTHING
    RETURNING id
  `) as { id: string }[];
  const created = inserted.length > 0;
  const upserted = created
    ? inserted
    : ((await tx`
        UPDATE awcms_inbox_conversations
        SET first_inbound_at = LEAST(first_inbound_at, ${fact.receivedAt}),
            last_inbound_at = GREATEST(last_inbound_at, ${fact.receivedAt}),
            business_scope_type = ${scopeType},
            business_scope_id = ${scopeId}::uuid,
            updated_at = CASE
              WHEN last_inbound_at < ${fact.receivedAt}
                OR first_inbound_at > ${fact.receivedAt}
                OR business_scope_id IS DISTINCT FROM ${scopeId}::uuid
              THEN now() ELSE updated_at END
        WHERE tenant_id = ${tenantId} AND source_kind = ${fact.sourceKind}
          AND source_ref = ${fact.sourceRef}
        RETURNING id
      `) as { id: string }[]);

  if (created) {
    await applyRecordedCustomerStates(
      tx,
      tenantId,
      fact.sourceKind,
      fact.sourceRef
    );
  }

  const rows = (await tx`
    SELECT id, status, customer_state, awaiting_since, answered_through,
           first_responded_at, sla_breached_at, business_scope_type,
           business_scope_id
    FROM awcms_inbox_conversations
    WHERE tenant_id = ${tenantId} AND id = ${upserted[0]!.id}
    FOR UPDATE
  `) as ConversationLockRow[];

  await startWait(tx, tenantId, rows[0]!, fact.receivedAt);

  return created ? "created" : "updated";
}

/**
 * Projects one event. Returns what happened; never throws for an event the
 * inbox does not track or a malformed payload (it is `ignored`).
 */
export async function projectEvent(
  tx: Bun.SQL,
  tenantId: string,
  event: ProjectableEvent
): Promise<ProjectionOutcome> {
  if (isInboxSourceEventType(event.eventType)) {
    return projectSourceEvent(tx, tenantId, event.id);
  }

  const fact = readEnvelope(event.eventType, event.payload);

  if (!fact) return "ignored";

  if (fact.kind === "inbound") return projectInbound(tx, tenantId, fact);

  const exists = (await tx`
    SELECT 1 FROM awcms_inbox_conversations
    WHERE tenant_id = ${tenantId} AND source_kind = ${fact.sourceKind}
      AND source_ref = ${fact.sourceRef}
  `) as unknown[];

  // No conversation yet: the creation path will read this event from the log.
  if (exists.length === 0) return "no_conversation";

  const applied = await applyCustomerState(
    tx,
    tenantId,
    fact.sourceKind,
    fact.sourceRef,
    fact.state,
    await sequenceOf(tx, tenantId, event)
  );

  return applied ? "state_applied" : "state_unchanged";
}

export type RebuildResult = {
  processed: number;
  created: number;
  nextAfterSequence: string;
  complete: boolean;
};

/**
 * Replays the projected event types from the log into the projection, in
 * `event_sequence` order, one bounded batch per call (ADR-0160 section 2).
 * Only events recorded inside the window are read, so a rebuild never
 * resurrects a conversation the retention purge already removed. Staff work
 * state is never reset; the projection is idempotent by value, so replaying an
 * event the consumer already applied changes nothing.
 */
export async function rebuildProjection(
  tx: Bun.SQL,
  tenantId: string,
  options: {
    afterSequence?: string;
    windowDays?: number;
    limit?: number;
    now?: Date;
  } = {}
): Promise<RebuildResult> {
  const after = options.afterSequence ?? "0";
  const limit = Math.min(
    options.limit ?? REBUILD_BATCH_LIMIT,
    REBUILD_BATCH_LIMIT
  );
  const now = options.now ?? new Date();
  const since = new Date(
    now.getTime() -
      (options.windowDays ?? DEFAULT_REBUILD_WINDOW_DAYS) * 86_400_000
  );
  const events = (await tx`
    SELECT id, event_type, payload, event_sequence::text AS seq
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId}
      AND event_type = ANY(${tx.array([...PROJECTED_EVENT_TYPES], "text")})
      AND event_version = '1.0'
      AND event_sequence > ${after}::bigint
      AND recorded_at >= ${since}
    ORDER BY event_sequence
    LIMIT ${limit}
  `) as {
    id: string;
    event_type: string;
    payload: Record<string, unknown>;
    seq: string;
  }[];
  let created = 0;

  for (const event of events) {
    const outcome = await projectEvent(tx, tenantId, {
      id: event.id,
      eventType: event.event_type,
      payload: event.payload,
      eventSequence: event.seq
    });

    if (outcome === "created") created += 1;
  }

  return {
    processed: events.length,
    created,
    nextAfterSequence:
      events.length > 0 ? events[events.length - 1]!.seq : after,
    complete: events.length < limit
  };
}
