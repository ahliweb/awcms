/**
 * The ONE derived event of the inbox projection (ADR-0187 section 2, Issue #1485
 * O2, slice S2): `awcms.omnichannel_inbox.conversation.contact_replied`.
 *
 * It is emitted from the projector CONSUMER (`module.ts`), right after
 * `projectEvent` applied a verified inbound, and from nowhere else:
 *
 * - **Never on a rebuild or a sweep.** `rebuildProjection` and the SLA job call
 *   `projectEvent` directly and never reach this file, so replaying history
 *   re-emits nothing. A redelivered envelope does not either: the runtime wraps
 *   the consumer in the effect ledger (`runtime_effect_once`), so the handler,
 *   and therefore this emission, runs at most once per source event, and a
 *   delivery replayed by an operator finds its marker.
 * - **Only a verified inbound.** The fact is read with `readEnvelope`, the
 *   projection's own reading of an envelope, so a membership update (a block),
 *   a consent change, a website withdrawal, a staff response, an outbound echo
 *   and a notice never produce it: none of them is an inbound fact.
 * - **Only an inbound that names a channel account.** The payload contract
 *   requires `channelAccountId` (a link binds a lead, an ACCOUNT and a contact,
 *   ADR-0148 section 6), and a website submission carries none: it is one
 *   message and the lead it creates is created BY it, so it can never be a
 *   reply after the cadence began. It is not emitted for a website submission.
 * - **Ids only.** `contactRef` is the opaque reference the source event already
 *   carries; never a body, a name, a Telegram id or a contact value.
 * - **The inbox stays off the lead.** It reads no `crm_*` table and learns no
 *   lead (ADR-0013: a System module emits, the domain module consumes).
 *
 * The append runs in the consumer's own transaction as `awcms_worker`
 * (`SELECT, INSERT` on the event and delivery tables since sql/022): a failure
 * rolls back the projection too, the delivery is retried, and no half state
 * exists.
 */
import { appendDomainEvent } from "../../domain-event-runtime/application/append-domain-event";
import { readEnvelope } from "../domain/envelope-reader";
import {
  CONTACT_REPLIED_EVENT_TYPE,
  CONTACT_REPLIED_EVENT_VERSION,
  INBOX_CONVERSATION_AGGREGATE_TYPE,
  OMNICHANNEL_INBOX_MODULE_KEY
} from "../domain/inbox-constants";

export type EmittableEnvelopeEvent = {
  id: string;
  eventType: string;
  payload: Record<string, unknown>;
  correlationId?: string | null;
};

export type ContactRepliedEmission =
  | { emitted: true; eventId: string }
  | {
      emitted: false;
      reason: "not_inbound" | "no_account" | "no_conversation";
    };

export async function emitContactReplied(
  tx: Bun.SQL,
  tenantId: string,
  event: EmittableEnvelopeEvent
): Promise<ContactRepliedEmission> {
  const fact = readEnvelope(event.eventType, event.payload);

  if (!fact || fact.kind !== "inbound") {
    return { emitted: false, reason: "not_inbound" };
  }

  if (fact.channelAccountId === null) {
    return { emitted: false, reason: "no_account" };
  }

  const conversation = (await tx`
    SELECT id FROM awcms_inbox_conversations
    WHERE tenant_id = ${tenantId} AND source_kind = ${fact.sourceKind}
      AND source_ref = ${fact.sourceRef}
  `) as { id: string }[];

  // `projectEvent` created or updated it a statement ago; none means the
  // projection did not apply this inbound, and nothing was applied to report.
  if (conversation.length === 0) {
    return { emitted: false, reason: "no_conversation" };
  }

  const appended = await appendDomainEvent(tx, tenantId, {
    eventType: CONTACT_REPLIED_EVENT_TYPE,
    eventVersion: CONTACT_REPLIED_EVENT_VERSION,
    aggregateType: INBOX_CONVERSATION_AGGREGATE_TYPE,
    aggregateId: conversation[0]!.id,
    producerModule: OMNICHANNEL_INBOX_MODULE_KEY,
    correlationId: event.correlationId ?? null,
    causationId: event.id,
    payload: {
      contractVersion: "1",
      privacyClass: "pseudonymous",
      sourceKind: fact.sourceKind,
      channelAccountId: fact.channelAccountId,
      contactRef: fact.sourceRef,
      sourceEventId: event.id,
      inboundAt: fact.receivedAt.toISOString()
    },
    occurredAt: fact.receivedAt
  });

  return { emitted: true, eventId: appended.eventId };
}
