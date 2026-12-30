/**
 * The `crm_follow_up.contact_signals` consumer (Issue #1485 O2, ADR-0187
 * sections 1, 2 and 4, ADR-0134): what `awcms.omnichannel_inbox.conversation.
 * contact_replied` means for staff follow-up work.
 *
 * The inbox (a System module, ADR-0013) EMITS the event; this module, a domain
 * module, CONSUMES it and calls its own port. The dependency therefore points
 * from the domain module to the System module's event, never the reverse, and
 * the inbox never learns a lead.
 *
 * ## What it trusts, and what it checks
 *
 * The payload is ids only (`sourceKind`, `channelAccountId`, `contactRef`,
 * `sourceEventId`, `inboundAt`): never a body, a name or a contact value. This
 * consumer checks, fail closed (an unusable event stops nothing, is logged at
 * warning with its tenant, event id and reason, and is not retried because a
 * retry cannot repair it):
 *   - the producer is `omnichannel_inbox` (any other module's event of that
 *     type is refused, so a forged event cannot stop a cadence);
 *   - every field has the shape the producer's contract promises;
 *   - `sourceEventId` names an INBOUND envelope event of this tenant, produced
 *     by the module that owns that envelope (`telegram_engagement` or
 *     `website_engagement`), and the payload is BOUND to it: the source kind
 *     matches the event type, and the channel account and contact reference are
 *     the ones the source event itself carries (Telegram: `channelAccountId`
 *     and `conversationRef`; website: the `submissionId`, which has no account
 *     of its own, so none is claimed for it). A payload that names another
 *     contact than its source is refused. The neutral interaction of a source
 *     another module declares (ADR-0206) is bound the same way, read with
 *     `readInboxSourceEvent`, so only the source's owner is believed.
 *
 * ## Ordering
 *
 * The stop is ordered by the `event_sequence` of the SOURCE (inbound) event,
 * not of the derived event and not by a clock: the derived event is emitted
 * later, and a message that created a lead would otherwise look "after" the
 * lead event and cancel its own first task. See `task-engine.ts`.
 *
 * ## Module state
 *
 * As for the lead stops: recorded whenever the deployment switch is on, even
 * while Module Management or the tenant switch is off, so a stop still wins
 * after the module is switched back on.
 */
import type { DomainEventForHandler } from "../../_shared/domain-event-consumer-contract";
import {
  INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE,
  INBOX_SOURCE_KEY_PATTERN,
  readInboxSourceEvent
} from "../../_shared/inbox-source-contract";
import { listModules } from "../../index";
import {
  CONTACT_REPLIED_EVENT,
  CONTACT_REPLIED_PRODUCER_MODULE,
  CONTACT_REPLY_SOURCE_EVENT_TYPES,
  CRM_FOLLOW_UP_MODULE_KEY,
  isCrmFollowUpEnabled
} from "../domain/crm-follow-up-constants";
import { log } from "../../../lib/logging/logger";
import { isUuid } from "../domain/crm-follow-up-validation";
import { recordContactStop, type ContactStopDeps } from "./contact-stop";
import type { CrmFollowUpContactStopResult } from "../../_shared/ports/crm-follow-up-stop-port";

type Sql = Bun.SQL;

const CONTACT_REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type ContactReplyResult =
  | {
      handled: false;
      reason: "inactive" | "ignored" | "malformed" | "forged";
    }
  | { handled: true; counts: CrmFollowUpContactStopResult };

/** What each inbound envelope event binds: its producer, the source kind it means and the payload fields that name the contact. */
const SOURCE_BINDINGS: Record<
  (typeof CONTACT_REPLY_SOURCE_EVENT_TYPES)[number],
  {
    producer: string;
    sourceKind: "telegram" | "website";
    contactField: string;
    accountField: string | null;
    kinds: { field: string; allowed: readonly string[] };
  }
> = {
  "awcms.telegram_engagement.interaction.received": {
    producer: "telegram_engagement",
    sourceKind: "telegram",
    contactField: "conversationRef",
    accountField: "channelAccountId",
    kinds: { field: "eventKind", allowed: ["message", "command"] }
  },
  "awcms.website_engagement.submission.received": {
    producer: "website_engagement",
    sourceKind: "website",
    contactField: "submissionId",
    accountField: null,
    kinds: { field: "kind", allowed: ["contact", "lead"] }
  }
};

function same(a: unknown, b: unknown): boolean {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a.toLowerCase() === b.toLowerCase()
  );
}

function refuse(
  tenantId: string,
  event: DomainEventForHandler,
  reason: "forged" | "malformed"
): ContactReplyResult {
  log("warning", "crm_follow_up.contact_reply_refused", {
    tenantId,
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    eventId: event.id,
    reason
  });

  return { handled: false, reason };
}

type SourceRow = {
  event_type: string;
  producer_module: string;
  payload: Record<string, unknown> | null;
  aggregate_type: string;
  aggregate_id: string;
};

type Claim = {
  sourceKind: string;
  contactRef: string;
  channelAccountId: string;
};

function boundToEnvelope(row: SourceRow, claim: Claim): boolean {
  const binding =
    SOURCE_BINDINGS[row.event_type as keyof typeof SOURCE_BINDINGS];
  const payload = row.payload ?? {};

  return (
    binding !== undefined &&
    row.producer_module === binding.producer &&
    claim.sourceKind === binding.sourceKind &&
    same(payload[binding.contactField], claim.contactRef) &&
    (binding.accountField === null ||
      same(payload[binding.accountField], claim.channelAccountId)) &&
    typeof payload[binding.kinds.field] === "string" &&
    binding.kinds.allowed.includes(payload[binding.kinds.field] as string)
  );
}

function boundToSourceInteraction(row: SourceRow, claim: Claim): boolean {
  const read = readInboxSourceEvent(listModules(), {
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    producerModule: row.producer_module,
    payload: row.payload
  });

  return (
    read.ok &&
    read.fact.kind === "interaction" &&
    read.fact.sourceKey === claim.sourceKind &&
    same(read.fact.contactRef, claim.contactRef) &&
    same(read.fact.channelAccountId, claim.channelAccountId)
  );
}

export async function handleContactReplied(
  tx: Sql,
  tenantId: string,
  event: DomainEventForHandler,
  deps: ContactStopDeps
): Promise<ContactReplyResult> {
  if (!isCrmFollowUpEnabled()) return { handled: false, reason: "inactive" };

  if (event.eventType !== CONTACT_REPLIED_EVENT) {
    return { handled: false, reason: "ignored" };
  }

  if (event.producerModule !== CONTACT_REPLIED_PRODUCER_MODULE) {
    return refuse(tenantId, event, "forged");
  }

  const payload = event.payload ?? {};
  const channelAccountId = payload.channelAccountId;
  const contactRef = payload.contactRef;
  const sourceEventId = payload.sourceEventId;
  const sourceKind = payload.sourceKind;
  const inboundAt =
    typeof payload.inboundAt === "string" && payload.inboundAt.length <= 40
      ? new Date(payload.inboundAt)
      : null;

  if (
    !isUuid(channelAccountId) ||
    typeof contactRef !== "string" ||
    !CONTACT_REF_PATTERN.test(contactRef) ||
    !isUuid(sourceEventId) ||
    typeof sourceKind !== "string" ||
    !INBOX_SOURCE_KEY_PATTERN.test(sourceKind) ||
    inboundAt === null ||
    Number.isNaN(inboundAt.getTime())
  ) {
    return refuse(tenantId, event, "malformed");
  }

  const source = (await tx`
    SELECT event_type, producer_module, payload, aggregate_type,
           aggregate_id::text AS aggregate_id,
           event_sequence::text AS event_sequence
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId} AND id = ${sourceEventId.toLowerCase()}
  `) as {
    event_type: string;
    producer_module: string;
    payload: Record<string, unknown> | null;
    aggregate_type: string;
    aggregate_id: string;
    event_sequence: string;
  }[];
  const row = source[0];
  const bound =
    row?.event_type === INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE
      ? boundToSourceInteraction(row, {
          sourceKind,
          contactRef,
          channelAccountId
        })
      : row !== undefined &&
        boundToEnvelope(row, { sourceKind, contactRef, channelAccountId });

  if (!row || !bound) return refuse(tenantId, event, "malformed");

  const counts = await recordContactStop(
    tx,
    tenantId,
    {
      channelAccountId,
      contactRef,
      kind: "reply_received",
      sourceEventId,
      sourceSequence: row.event_sequence,
      occurredAt: inboundAt,
      producerModule: CONTACT_REPLIED_PRODUCER_MODULE
    },
    deps
  );

  return { handled: true, counts };
}
