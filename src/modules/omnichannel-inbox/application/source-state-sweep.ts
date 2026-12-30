/**
 * The SLA job's safety net for consent changes and erasures of a source another
 * module owns (Issue #2322, ADR-0206) that the consumer did not apply
 * (dead-lettered, or the inbox was off).
 *
 * It must NOT import the module registry, directly or through another file: the
 * SLA job runs as `awcms_app`, and the registry's import closure reaches the
 * worker client, which would hand that job the worker login as well
 * (`ops/run-job.sh`). Ownership is therefore read from the log: an event is
 * applied only when the module that published it also published an interaction
 * of that conversation under the same source key.
 *
 * This is weaker than the consumer path: it does not check the source
 * declaration, nor that the projector believed that interaction. It also
 * depends on that interaction still being in the log: event retention
 * (`sql/993`) can be shorter than a conversation's, and after the purge an
 * event the consumer missed is not applied here (a rebuild reads it).
 */
import {
  INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE,
  INBOX_SOURCE_CONTACT_AGGREGATE_TYPE,
  INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE,
  INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE,
  INBOX_SOURCE_EVENT_VERSION,
  INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE,
  inboxSourceShapeErrors
} from "../../_shared/inbox-source-contract";
import { CUSTOMER_STATE_SWEEP_BATCH } from "../domain/inbox-constants";
import { applyCustomerState } from "./conversation-writes";

/**
 * Only events newer than the state already applied are read, so nothing that was
 * applied fills the batch again.
 */
export async function applyRecentSourceCustomerStates(
  tx: Bun.SQL,
  tenantId: string,
  since: Date
): Promise<number> {
  // Erasures first: they are terminal, whatever was recorded after them.
  const events = (await tx`
    SELECT e.event_type, e.aggregate_type, e.aggregate_id::text AS aggregate_id,
           e.payload, e.event_sequence::text AS seq,
           c.source_kind, c.source_ref::text AS source_ref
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
      AND e.event_sequence > c.customer_state_sequence
      AND c.customer_state <> 'withdrawn'
      AND EXISTS (
        SELECT 1 FROM awcms_domain_events i
        WHERE i.tenant_id = e.tenant_id
          AND i.aggregate_type = ${INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE}
          AND i.aggregate_id = c.source_ref
          AND i.event_type = ${INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE}
          AND i.producer_module = e.producer_module
          AND i.payload->>'sourceKey' = c.source_kind
      )
    ORDER BY (e.event_type = ${INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE}) DESC,
             e.event_sequence DESC
    LIMIT ${CUSTOMER_STATE_SWEEP_BATCH}
  `) as {
    event_type: string;
    aggregate_type: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
    seq: string;
    source_kind: string;
    source_ref: string;
  }[];
  let applied = 0;

  for (const event of events) {
    const shapeErrors = inboxSourceShapeErrors({
      eventType: event.event_type,
      aggregateType: event.aggregate_type,
      aggregateId: event.aggregate_id,
      payload: event.payload
    });

    if (shapeErrors.length > 0) continue;

    const changed = await applyCustomerState(
      tx,
      tenantId,
      event.source_kind,
      event.source_ref,
      event.event_type === INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE
        ? "withdrawn"
        : event.payload.action === "opt_out"
          ? "opted_out"
          : "active",
      event.seq
    );

    if (changed) applied += 1;
  }

  return applied;
}
