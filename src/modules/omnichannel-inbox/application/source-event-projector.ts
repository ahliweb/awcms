/**
 * Projection of the four neutral events of a source another module owns (Issue
 * #2322, ADR-0206). Same rules as the built-in channels: idempotent by value, so
 * a redelivery, a sweep and a rebuild converge on the same row, and no event is
 * appended here.
 *
 * Every event is read back from the log by id, with the envelope's aggregate and
 * producer, and believed only through `readInboxSourceEvent`.
 *
 * - An interaction and a reply are projected only while the source module is on
 *   for the tenant. Consent and erasure are always applied: dropping one would
 *   leave a contact answerable that must not be.
 * - An interaction may name a channel account only of a provider its source
 *   declares; otherwise nothing is projected (the account decides who sees the
 *   row, so an unexpected one is never guessed around).
 * - An event that arrives before its conversation is read back when the
 *   conversation is created.
 */
import {
  INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE,
  INBOX_SOURCE_CONTACT_AGGREGATE_TYPE,
  INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE,
  INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE,
  INBOX_SOURCE_EVENT_VERSION,
  INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE,
  INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE,
  readInboxSourceEvent,
  type InboxSourceFact
} from "../../_shared/inbox-source-contract";
import { listModules } from "../../index";
import { resolveModuleEnabled } from "../../identity-access/application/auth-context";
import { log } from "../../../lib/logging/logger";
import {
  CUSTOMER_STATE_SWEEP_BATCH,
  OMNICHANNEL_INBOX_MODULE_KEY,
  type CustomerState
} from "../domain/inbox-constants";
import type { ProjectionOutcome } from "./conversation-projector";
import {
  accountScope,
  applyCustomerState,
  startWait,
  type ConversationLockRow
} from "./conversation-writes";
import {
  declaredInboxSources,
  type DeclaredInboxSource
} from "./inbox-sources";

type InteractionFact = Extract<InboxSourceFact, { kind: "interaction" }>;

export type SourceEvent = {
  fact: InboxSourceFact;
  source: DeclaredInboxSource;
  sequence: string;
  recordedAt: Date;
};

/** How far a reply may be dated past its own recording (clock skew). sql/1360 holds the same value. */
const REPLY_SKEW_MS = 5 * 60_000;

/** One event of the log as a believed fact, or `null`. */
export async function readSourceEvent(
  tx: Bun.SQL,
  tenantId: string,
  eventId: string
): Promise<SourceEvent | null> {
  const rows = (await tx`
    SELECT event_type, event_version, aggregate_type, aggregate_id::text AS aggregate_id,
           producer_module, payload, event_sequence::text AS seq, recorded_at
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId} AND id = ${eventId}
  `) as {
    event_type: string;
    event_version: string;
    aggregate_type: string;
    aggregate_id: string;
    producer_module: string;
    payload: Record<string, unknown>;
    seq: string;
    recorded_at: Date;
  }[];
  const row = rows[0];

  if (!row || row.event_version !== INBOX_SOURCE_EVENT_VERSION) return null;

  const read = readInboxSourceEvent(listModules(), {
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    producerModule: row.producer_module,
    payload: row.payload
  });
  const source = read.ok
    ? declaredInboxSources().find(
        (entry) => entry.sourceKey === read.fact.sourceKey
      )
    : undefined;

  if (!read.ok || !source) {
    log("warning", "omnichannel_inbox.source_event_refused", {
      tenantId,
      moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
      eventId,
      reason: read.ok ? "unknown_source" : read.reason
    });

    return null;
  }

  return {
    fact: read.fact,
    source,
    sequence: row.seq,
    recordedAt: row.recorded_at
  };
}

function refuseInteraction(
  tenantId: string,
  eventId: string,
  reason: "account_not_allowed" | "contact_mismatch"
): ProjectionOutcome {
  log("warning", "omnichannel_inbox.source_interaction_refused", {
    tenantId,
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    eventId,
    reason
  });

  return "ignored";
}

async function lockByRef(
  tx: Bun.SQL,
  tenantId: string,
  sourceKind: string,
  sourceRef: string
) {
  const rows = (await tx`
    SELECT id, status, customer_state, awaiting_since, answered_through,
           first_responded_at, last_responded_at, sla_breached_at,
           business_scope_type, business_scope_id, first_inbound_at,
           last_inbound_at
    FROM awcms_inbox_conversations
    WHERE tenant_id = ${tenantId} AND source_kind = ${sourceKind}
      AND source_ref = ${sourceRef}
    FOR UPDATE
  `) as (ConversationLockRow & {
    last_responded_at: Date | null;
    first_inbound_at: Date;
    last_inbound_at: Date;
  })[];

  return rows[0] ?? null;
}

/** The first interaction of this conversation received after `after`, from the log. */
async function firstInboundAfter(
  tx: Bun.SQL,
  tenantId: string,
  source: DeclaredInboxSource,
  conversationRef: string,
  after: Date
): Promise<Date | null> {
  const rows = (await tx`
    SELECT min((payload->>'receivedAt')::timestamptz) AS at
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId}
      AND aggregate_type = ${INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE}
      AND aggregate_id = ${conversationRef}
      AND event_type = ${INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE}
      AND event_version = ${INBOX_SOURCE_EVENT_VERSION}
      AND producer_module = ${source.moduleKey}
      AND payload->>'sourceKey' = ${source.sourceKey}
      AND (payload->>'receivedAt')::timestamptz > ${after}
  `) as { at: Date | null }[];

  return rows[0]?.at ?? null;
}

/**
 * A staff reply made through the source module: the response stamps move, a
 * wait that began at or before the reply ends, and a message received after the
 * reply starts the next wait. Returns whether the row changed.
 */
async function applyReply(
  tx: Bun.SQL,
  tenantId: string,
  source: DeclaredInboxSource,
  conversationRef: string,
  repliedAt: Date,
  sequence: string
): Promise<boolean> {
  const row = await lockByRef(tx, tenantId, source.sourceKey, conversationRef);

  // Something sent before the first message answers nothing.
  if (!row || repliedAt < row.first_inbound_at) return false;

  const endsWait =
    row.awaiting_since !== null && row.awaiting_since <= repliedAt;
  const changes =
    endsWait ||
    row.first_responded_at === null ||
    repliedAt < row.first_responded_at ||
    row.last_responded_at === null ||
    repliedAt > row.last_responded_at ||
    row.answered_through === null ||
    repliedAt > row.answered_through;

  if (!changes) return false;

  await tx`
    UPDATE awcms_inbox_conversations
    SET first_responded_at = LEAST(first_responded_at, ${repliedAt}::timestamptz),
        last_responded_at = GREATEST(last_responded_at, ${repliedAt}::timestamptz),
        answered_through = GREATEST(answered_through, ${repliedAt}::timestamptz),
        reply_event_sequence = ${sequence}::bigint,
        awaiting_since = CASE WHEN ${endsWait}::boolean THEN NULL ELSE awaiting_since END,
        response_due_kind = CASE WHEN ${endsWait}::boolean THEN NULL ELSE response_due_kind END,
        response_due_at = CASE WHEN ${endsWait}::boolean THEN NULL ELSE response_due_at END,
        sla_breached_at = CASE WHEN ${endsWait}::boolean THEN NULL ELSE sla_breached_at END,
        version = version + 1,
        updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${row.id}
  `;

  if (endsWait && row.last_inbound_at > repliedAt) {
    const next = await firstInboundAfter(
      tx,
      tenantId,
      source,
      conversationRef,
      repliedAt
    );
    const fresh = await lockByRef(
      tx,
      tenantId,
      source.sourceKey,
      conversationRef
    );

    if (next && fresh) await startWait(tx, tenantId, fresh, next);
  }

  return true;
}

/**
 * What the log already holds about a conversation that is being created: the
 * contact's consent changes and erasure, then the first and the latest reply.
 */
async function applyRecordedHistory(
  tx: Bun.SQL,
  tenantId: string,
  source: DeclaredInboxSource,
  fact: InteractionFact
): Promise<void> {
  // The erasure first: it is terminal, whatever was recorded after it.
  const states = (await tx`
    SELECT event_type, payload->>'action' AS action, event_sequence::text AS seq
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId}
      AND aggregate_type = ${INBOX_SOURCE_CONTACT_AGGREGATE_TYPE}
      AND aggregate_id = ${fact.contactRef}
      AND event_type IN (${INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE},
                         ${INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE})
      AND event_version = ${INBOX_SOURCE_EVENT_VERSION}
      AND producer_module = ${source.moduleKey}
      AND payload->>'sourceKey' = ${source.sourceKey}
    ORDER BY (event_type = ${INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE}) DESC,
             event_sequence DESC
    LIMIT 200
  `) as { event_type: string; action: string | null; seq: string }[];

  for (const state of states) {
    await applyCustomerState(
      tx,
      tenantId,
      source.sourceKey,
      fact.conversationRef,
      state.event_type === INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE
        ? "withdrawn"
        : consentState(state.action),
      state.seq
    );
  }

  const replies = (await tx`
    WITH replies AS (
      SELECT (payload->>'repliedAt')::timestamptz AS at, event_sequence
      FROM awcms_domain_events
      WHERE tenant_id = ${tenantId}
        AND aggregate_type = ${INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE}
        AND aggregate_id = ${fact.conversationRef}
        AND event_type = ${INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE}
        AND event_version = ${INBOX_SOURCE_EVENT_VERSION}
        AND producer_module = ${source.moduleKey}
        AND payload->>'sourceKey' = ${source.sourceKey}
        AND (payload->>'repliedAt')::timestamptz
              <= recorded_at + interval '5 minutes'
        AND (payload->>'repliedAt')::timestamptz >= ${fact.receivedAt}
    )
    (SELECT at, event_sequence::text AS seq FROM replies ORDER BY at, event_sequence LIMIT 1)
    UNION ALL
    (SELECT at, event_sequence::text AS seq FROM replies ORDER BY at DESC, event_sequence DESC LIMIT 1)
  `) as { at: Date; seq: string }[];

  for (const reply of replies) {
    await applyReply(
      tx,
      tenantId,
      source,
      fact.conversationRef,
      reply.at,
      reply.seq
    );
  }
}

function consentState(action: string | null): CustomerState {
  return action === "opt_out" ? "opted_out" : "active";
}

async function projectInteraction(
  tx: Bun.SQL,
  tenantId: string,
  eventId: string,
  source: DeclaredInboxSource,
  fact: InteractionFact
): Promise<ProjectionOutcome> {
  if (fact.channelAccountId !== null) {
    const accounts = (await tx`
      SELECT provider FROM awcms_channel_accounts
      WHERE tenant_id = ${tenantId} AND id = ${fact.channelAccountId}
    `) as { provider: string }[];

    if (
      !accounts[0] ||
      !(source.channelProviders ?? []).includes(accounts[0].provider)
    ) {
      return refuseInteraction(tenantId, eventId, "account_not_allowed");
    }
  }

  const scope = await accountScope(tx, tenantId, fact.channelAccountId);
  const inserted = (await tx`
    INSERT INTO awcms_inbox_conversations
      (tenant_id, source_kind, source_ref, contact_ref, channel_account_id,
       business_scope_type, business_scope_id, first_inbound_at, last_inbound_at)
    VALUES (${tenantId}, ${source.sourceKey}, ${fact.conversationRef},
            ${fact.contactRef}, ${fact.channelAccountId}, ${scope?.type ?? null},
            ${scope?.id ?? null}, ${fact.receivedAt}, ${fact.receivedAt})
    ON CONFLICT (tenant_id, source_kind, source_ref) DO NOTHING
    RETURNING id
  `) as { id: string }[];
  const created = inserted.length > 0;

  if (created) {
    await applyRecordedHistory(tx, tenantId, source, fact);
  } else {
    const existing = (await tx`
      SELECT contact_ref, channel_account_id FROM awcms_inbox_conversations
      WHERE tenant_id = ${tenantId} AND source_kind = ${source.sourceKey}
        AND source_ref = ${fact.conversationRef}
    `) as { contact_ref: string; channel_account_id: string | null }[];

    // A conversation belongs to one contact for good.
    if (existing[0]!.contact_ref !== fact.contactRef) {
      return refuseInteraction(tenantId, eventId, "contact_mismatch");
    }

    // The conversation keeps the account it was created with, so its scope
    // follows THAT account.
    const current = await accountScope(
      tx,
      tenantId,
      existing[0]!.channel_account_id
    );

    await tx`
      UPDATE awcms_inbox_conversations
      SET first_inbound_at = LEAST(first_inbound_at, ${fact.receivedAt}),
          last_inbound_at = GREATEST(last_inbound_at, ${fact.receivedAt}),
          business_scope_type = ${current?.type ?? null},
          business_scope_id = ${current?.id ?? null}::uuid,
          updated_at = CASE
            WHEN last_inbound_at < ${fact.receivedAt}
              OR first_inbound_at > ${fact.receivedAt}
              OR business_scope_id IS DISTINCT FROM ${current?.id ?? null}::uuid
            THEN now() ELSE updated_at END
      WHERE tenant_id = ${tenantId} AND source_kind = ${source.sourceKey}
        AND source_ref = ${fact.conversationRef}
    `;
  }

  const row = await lockByRef(
    tx,
    tenantId,
    source.sourceKey,
    fact.conversationRef
  );

  await startWait(tx, tenantId, row!, fact.receivedAt);

  return created ? "created" : "updated";
}

/** Projects one neutral event of the log. Never throws for an event it does not believe. */
export async function projectSourceEvent(
  tx: Bun.SQL,
  tenantId: string,
  eventId: string
): Promise<ProjectionOutcome> {
  const event = await readSourceEvent(tx, tenantId, eventId);

  if (!event) return "ignored";

  const { fact, source, sequence, recordedAt } = event;

  if (fact.kind === "interaction" || fact.kind === "reply") {
    if (!(await resolveModuleEnabled(tx, tenantId, source.moduleKey))) {
      return "ignored";
    }
  }

  switch (fact.kind) {
    case "interaction":
      return projectInteraction(tx, tenantId, eventId, source, fact);
    case "reply": {
      if (fact.repliedAt.getTime() > recordedAt.getTime() + REPLY_SKEW_MS) {
        return "ignored";
      }

      const exists = (await tx`
        SELECT 1 FROM awcms_inbox_conversations
        WHERE tenant_id = ${tenantId} AND source_kind = ${source.sourceKey}
          AND source_ref = ${fact.conversationRef}
      `) as unknown[];

      if (exists.length === 0) return "no_conversation";

      return (await applyReply(
        tx,
        tenantId,
        source,
        fact.conversationRef,
        fact.repliedAt,
        sequence
      ))
        ? "reply_applied"
        : "reply_unchanged";
    }
    default: {
      // Consent and erasure name the contact: every conversation it holds.
      const conversations = (await tx`
        SELECT source_ref::text AS source_ref FROM awcms_inbox_conversations
        WHERE tenant_id = ${tenantId} AND source_kind = ${source.sourceKey}
          AND contact_ref = ${fact.contactRef}
        ORDER BY id
      `) as { source_ref: string }[];

      if (conversations.length === 0) return "no_conversation";

      const state: CustomerState =
        fact.kind === "erasure" ? "withdrawn" : consentState(fact.action);
      let applied = false;

      for (const conversation of conversations) {
        applied =
          (await applyCustomerState(
            tx,
            tenantId,
            source.sourceKey,
            conversation.source_ref,
            state,
            sequence
          )) || applied;
      }

      return applied ? "state_applied" : "state_unchanged";
    }
  }
}

/**
 * The SLA job's safety net for consent changes and erasures the consumer did not
 * apply (dead-lettered, or the inbox was off). Only events of a declared source
 * from its owner, and newer than the applied state, are read, so nothing that
 * can never apply fills the batch.
 */
export async function applyRecentSourceCustomerStates(
  tx: Bun.SQL,
  tenantId: string,
  since: Date
): Promise<number> {
  const owners = declaredInboxSources().map(
    (source) => `${source.moduleKey}:${source.sourceKey}`
  );

  if (owners.length === 0) return 0;

  const events = (await tx`
    SELECT DISTINCT e.id, e.event_sequence,
           (e.event_type = ${INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE}) AS erasure
    FROM awcms_domain_events e
    JOIN awcms_inbox_conversations c
      ON c.tenant_id = e.tenant_id
     AND c.contact_ref = e.aggregate_id
     AND c.source_kind = e.payload->>'sourceKey'
    WHERE e.tenant_id = ${tenantId}
      AND e.event_type IN (${INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE},
                           ${INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE})
      AND e.aggregate_type = ${INBOX_SOURCE_CONTACT_AGGREGATE_TYPE}
      AND e.event_version = ${INBOX_SOURCE_EVENT_VERSION}
      AND e.recorded_at >= ${since}
      AND (e.producer_module || ':' || (e.payload->>'sourceKey'))
            = ANY(${tx.array(owners, "text")})
      AND e.event_sequence > c.customer_state_sequence
      AND c.customer_state <> 'withdrawn'
    ORDER BY erasure DESC, e.event_sequence DESC
    LIMIT ${CUSTOMER_STATE_SWEEP_BATCH}
  `) as { id: string }[];
  let applied = 0;

  for (const event of events) {
    if (
      (await projectSourceEvent(tx, tenantId, event.id)) === "state_applied"
    ) {
      applied += 1;
    }
  }

  return applied;
}
