/**
 * The decision core of the `inbound_message` intake (Issue #1674, ADR-0153
 * section 4, O8; owner decision of 16 December 2026): what a
 * `telegram_engagement.interaction.received` event means for `crm_leads`, as a
 * PURE function of the event and the tenant's rule. No database, no I/O, so every
 * refusal below is a unit test.
 *
 * ## What it decides
 *
 *   - the event is what it says it is: the registered type and version, produced
 *     by `telegram_engagement` (an event another module appended under that type
 *     is `forged`, never acted on), with the shape the producer's contract
 *     promises (`malformed` otherwise: a retry cannot repair it);
 *   - only a `message` can create a lead. A `/start` (`command`) and a
 *     `membership` update are a `skip`, never a lead: someone who only started
 *     the bot has not asked for anything;
 *   - the tenant's RULE for that channel account says to create a lead: no rule, a
 *     disabled rule (the default) or a kind the rule does not name is a `skip`;
 *   - the touch the lead would be born with: kind `inbound_message`, the channel
 *     ACCOUNT as the channel reference, the CONTACT reference as the event key
 *     (one lead per contact), the legal basis the RULE states (the controller's
 *     statement, ADR-0153 section 5: never `not_stated`).
 *
 * ## What it never does
 *
 * It copies NO identifier and no content: the event carries none (ADR-0150
 * section 1) and this function ignores any key the contract does not name, so a
 * producer that one day put a name or a body into the payload would still not
 * reach a lead. It grants no consent, creates no profile and links no contact
 * (N2, N3): linking stays a staff action through `contact_link_evidence`.
 * Whether the contact is still `started` (not stopped, blocked or erased) and
 * whether the message really exists are facts the DATABASE function checks; this
 * pure twin cannot see them.
 *
 * ## The intake key
 *
 * `(inbound_message, channel account, contact reference)`. The contact reference
 * is the account-scoped opaque id `telegram_engagement` mints, never a Telegram
 * id, so a later message of the same contact is the same key.
 */
import {
  EARLIEST_BUSINESS_DATE,
  LEGAL_BASES,
  TELEGRAM_ENGAGEMENT_PRODUCER_MODULE,
  TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE,
  type InboundMessageRuleKind,
  type LegalBasis
} from "./crm-leads-constants";
import { MAX_FUTURE_SKEW_MS, isUuid } from "./crm-leads-validation";

/** What the tenant states for one Telegram channel account (O8: absent or disabled means no lead). */
export type InboundMessageRule = {
  /** The tenant the rule belongs to: judged against the delivery's tenant. */
  tenantId: string;
  /** The channel account id of the Telegram bot. */
  accountId: string;
  pipelineId: string;
  /** The event kinds that create a lead; today only `message`. */
  kinds: readonly InboundMessageRuleKind[];
  /** The controller's stated basis; `not_stated` can never be enabled. */
  legalBasis: Exclude<LegalBasis, "not_stated">;
  enabled: boolean;
};

/** The event, as `DomainEventForHandler` narrows it (only what is read here). */
export type TelegramInteractionEvent = {
  eventType: string;
  eventVersion: string;
  producerModule: string;
  payload: Record<string, unknown> | null;
};

export type InboundMessageTouch = {
  kind: "inbound_message";
  /** The channel account id: the channel reference of the touch. */
  channelAccountId: string;
  /** The contact reference: the replay key of the touch (one lead per contact). */
  externalEventId: string;
  legalBasis: Exclude<LegalBasis, "not_stated">;
};

export type InboundMessagePlan =
  | {
      outcome: "create";
      pipelineId: string;
      touch: InboundMessageTouch;
    }
  | { outcome: "skip"; reason: InboundSkipReason }
  | { outcome: "refuse"; reason: InboundRefuseReason };

export type InboundSkipReason =
  "no_rule" | "rule_disabled" | "rule_without_legal_basis" | "kind_not_ruled";
export type InboundRefuseReason = "ignored" | "forged" | "malformed";

const EVENT_KINDS = ["message", "command", "membership"] as const;
/** Telegram's update id, as the producer writes it (`String(updateId)`): digits only, inside a PostgreSQL bigint. */
const UPDATE_ID = /^\d{1,18}$/;
/** Strict ISO-8601 UTC, as the producer writes it (`toISOString`); nothing `new Date` would merely tolerate. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const EARLIEST_INSTANT = new Date(`${EARLIEST_BUSINESS_DATE}T00:00:00Z`);

function validInstant(value: unknown, now: Date): boolean {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return false;

  const parsed = new Date(value);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed >= EARLIEST_INSTANT &&
    parsed.getTime() <= now.getTime() + MAX_FUTURE_SKEW_MS
  );
}

/** What an accepted event states about the interaction (rule-independent). */
export type ParsedTelegramInteraction = {
  eventKind: (typeof EVENT_KINDS)[number];
  accountId: string;
  contactRef: string;
  /** The per-bot Telegram update id, decimal digits (it is a bigint in the database). */
  updateId: string;
};

/**
 * The event half of the decision, with no rule: the registered type, version and
 * producer and the contract's shape. The consumer runs THIS before it asks the
 * database, whose function then decides the message, the contact and the rule
 * (the worker can read none of them).
 */
export function parseTelegramInteraction(
  event: TelegramInteractionEvent,
  now: Date = new Date()
):
  | { outcome: "parsed"; interaction: ParsedTelegramInteraction }
  | { outcome: "refuse"; reason: InboundRefuseReason } {
  if (event.eventType !== TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE) {
    return { outcome: "refuse", reason: "ignored" };
  }

  if (event.producerModule !== TELEGRAM_ENGAGEMENT_PRODUCER_MODULE) {
    return { outcome: "refuse", reason: "forged" };
  }

  const payload = event.payload;

  if (
    event.eventVersion !== "1.0" ||
    payload === null ||
    typeof payload !== "object"
  ) {
    return { outcome: "refuse", reason: "malformed" };
  }

  if (
    payload.contractVersion !== "1" ||
    payload.provider !== "telegram" ||
    payload.provenance !== "secret_header" ||
    !isUuid(payload.channelAccountId) ||
    !isUuid(payload.conversationRef) ||
    !isUuid(payload.senderRef) ||
    // The producer writes the contact id as both; a payload that names two
    // different references is not the contract's shape.
    payload.conversationRef.toLowerCase() !== payload.senderRef.toLowerCase() ||
    typeof payload.eventKind !== "string" ||
    !(EVENT_KINDS as readonly string[]).includes(payload.eventKind) ||
    typeof payload.providerEventId !== "string" ||
    !UPDATE_ID.test(payload.providerEventId) ||
    !validInstant(payload.occurredAt, now) ||
    !validInstant(payload.receivedAt, now)
  ) {
    return { outcome: "refuse", reason: "malformed" };
  }

  return {
    outcome: "parsed",
    interaction: {
      eventKind: payload.eventKind as ParsedTelegramInteraction["eventKind"],
      accountId: payload.channelAccountId.toLowerCase(),
      contactRef: payload.conversationRef.toLowerCase(),
      updateId: payload.providerEventId
    }
  };
}

/**
 * The reference rule semantics (the plan for one event under the tenant's rule
 * for its channel account; `null` when the tenant has none). The DATABASE
 * function `awcms_crm_lead_inbound_intake` (sql/945) is the authority at
 * runtime; this is its pure twin for the facts an event and a rule can state, and
 * `crm-leads-inbound-message-intake.integration.test.ts` pins that the two agree
 * on every rule state. Total: never throws on any payload.
 */
export function planInboundMessageLead(
  event: TelegramInteractionEvent,
  rule: InboundMessageRule | null,
  context: { tenantId: string; now?: Date }
): InboundMessagePlan {
  const parsed = parseTelegramInteraction(event, context.now ?? new Date());

  if (parsed.outcome === "refuse") return parsed;

  const { eventKind, accountId, contactRef } = parsed.interaction;

  // Only a message creates a lead; a `/start` or a membership update never does,
  // whatever the rule says (owner decision of 16 December 2026).
  if (eventKind !== "message") {
    return { outcome: "skip", reason: "kind_not_ruled" };
  }

  // The rule must be the rule OF THIS ACCOUNT: a caller that hands the planner
  // another account's rule gets no lead, not a lead in that rule's pipeline.
  if (
    rule === null ||
    rule.accountId.toLowerCase() !== accountId ||
    rule.tenantId.toLowerCase() !== context.tenantId.toLowerCase()
  ) {
    return { outcome: "skip", reason: "no_rule" };
  }

  if (!rule.enabled) return { outcome: "skip", reason: "rule_disabled" };

  // Runtime guard behind the database CHECK: an enabled rule that states no
  // legal basis creates nothing (the controller has not made its statement).
  if (
    (rule.legalBasis as string) === "not_stated" ||
    !(LEGAL_BASES as readonly string[]).includes(rule.legalBasis)
  ) {
    return { outcome: "skip", reason: "rule_without_legal_basis" };
  }

  if (!rule.kinds.includes(eventKind as InboundMessageRuleKind)) {
    return { outcome: "skip", reason: "kind_not_ruled" };
  }

  return {
    outcome: "create",
    pipelineId: rule.pipelineId,
    touch: {
      kind: "inbound_message",
      channelAccountId: accountId,
      externalEventId: contactRef,
      legalBasis: rule.legalBasis
    }
  };
}
