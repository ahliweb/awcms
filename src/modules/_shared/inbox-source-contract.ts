/**
 * Conversation sources of the staff inbox that another module owns (Issue
 * #2322, ADR-0206 `Proposed`, refining ADR-0160 and ADR-0187).
 *
 * `omnichannel_inbox` projects two channels of its own, `telegram` and
 * `website`. A module of the app adds another one without editing the inbox: it
 * declares the source in its OWN `module.ts`
 * (`ModuleDescriptor.inboxConversationSources`) and publishes the four neutral,
 * BODY-FREE events below through the domain-event outbox. In `_shared` because
 * a module must not import the inbox to publish to it (ADR-0013).
 *
 * The events carry ids, closed words and instants only. Every payload is a
 * CLOSED object: a field that is not listed is refused, both by
 * `buildInboxSourceEvent` and by the outbox itself, so a message text, a name,
 * a number or an address cannot be put in the event log through these types.
 * The two references are UUIDs the source module MINTS AT RANDOM. They are
 * never derived from a phone number, a user name or a provider's id (a hash or
 * a name-based UUID of one is that identifier in another form).
 *
 * The inbox projects them into body-free conversation rows
 * (`omnichannel-inbox/application/source-event-projector.ts`).
 *
 * Reading: `readInboxSourceEvent` is the ONE way to read these events. It
 * checks the shape and the ownership of the source together, so a consumer
 * cannot believe an event without asking who published it.
 *
 * Ordering: a producer serialises PER CONTACT across all four event types,
 * also across the two aggregates (a conversation and its contact), before it
 * appends (`event_sequence` is assigned at INSERT and visible at COMMIT).
 * Otherwise an interaction can commit after an erasure that carries a higher
 * sequence. Publish in the same transaction as the change the event describes.
 * The projector reads the contact's history when it inserts a conversation,
 * because a consent change or an erasure can come first. Nothing about a
 * contact is published after its erasure.
 */

export const INBOX_SOURCE_CONTRACT_VERSION = "1";
export const INBOX_SOURCE_EVENT_VERSION = "1.0";

export const INBOX_SOURCE_EVENT_PREFIX = "awcms.inbox_source.";

/** A person wrote on the channel. */
export const INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE =
  "awcms.inbox_source.interaction.received";
/** A staff member answered through the source module's own route. */
export const INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE =
  "awcms.inbox_source.reply.recorded";
/** Whether the contact may be answered changed. */
export const INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE =
  "awcms.inbox_source.consent.changed";
/** The source module erased the contact. */
export const INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE =
  "awcms.inbox_source.contact.erased";

export const INBOX_SOURCE_EVENT_TYPES = [
  INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE,
  INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE,
  INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE,
  INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE
] as const;

export const INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE =
  "inbox_source.conversation";
export const INBOX_SOURCE_CONTACT_AGGREGATE_TYPE = "inbox_source.contact";

/** The inbox's own two channels. No module may declare them. */
export const RESERVED_INBOX_SOURCE_KEYS: readonly string[] = [
  "telegram",
  "website"
];

/**
 * The shape of a source key. `awcms_inbox_conversations_source_kind_check`
 * (sql/1232) holds the same expression.
 */
export const INBOX_SOURCE_KEY_PATTERN = /^[a-z][a-z0-9_]{2,39}$/;

export type ModuleInboxConversationSource = {
  /** What `source_kind` holds for a conversation of this source. Unique across the composed registry, never changed once a conversation exists. */
  sourceKey: string;
  /** English name of the channel, for the staff screens. */
  label: string;
  description: string;
  /**
   * The channel-account providers an interaction of this source may name. Absent
   * or empty: it names no account, and its conversations are tenant-wide.
   */
  channelProviders?: readonly string[];
};

/** The facts of one neutral event, after validation. References are lower-case UUIDs. */
export type InboxSourceFact =
  | {
      kind: "interaction";
      sourceKey: string;
      conversationRef: string;
      contactRef: string;
      /** The `channel_accounts` id the message arrived on, or `null`: then the conversation is tenant-wide. */
      channelAccountId: string | null;
      /** The server's receipt time, never a provider's time: the SLA clock. */
      receivedAt: Date;
    }
  | {
      kind: "reply";
      sourceKey: string;
      conversationRef: string;
      repliedAt: Date;
    }
  | {
      kind: "consent";
      sourceKey: string;
      contactRef: string;
      action: "opt_in" | "opt_out";
      occurredAt: Date;
    }
  | {
      kind: "erasure";
      sourceKey: string;
      contactRef: string;
      erasedAt: Date;
    };

export type InboxSourceEventParts = {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
};

/** A stored event as a consumer receives it (`DomainEventForHandler` fits). */
export type InboxSourceEnvelope = InboxSourceEventParts & {
  producerModule: string;
};

export type InboxSourceReadResult =
  | { ok: true; fact: InboxSourceFact }
  | {
      ok: false;
      reason: "invalid" | "unknown_source" | "foreign_producer";
      errors: string[];
    };

type InboxSourceParseResult =
  { ok: true; fact: InboxSourceFact } | { ok: false; errors: string[] };

type Shape = {
  required: readonly string[];
  optional: readonly string[];
  privacyClass: "pseudonymous" | "consent";
  aggregateType: string;
  aggregateRef: "conversationRef" | "contactRef";
  instant: "receivedAt" | "repliedAt" | "occurredAt" | "erasedAt";
};

const COMMON = ["contractVersion", "privacyClass", "sourceKey"] as const;

const SHAPES: Readonly<Record<string, Shape>> = {
  [INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE]: {
    required: [...COMMON, "conversationRef", "contactRef", "receivedAt"],
    optional: ["channelAccountId"],
    privacyClass: "pseudonymous",
    aggregateType: INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE,
    aggregateRef: "conversationRef",
    instant: "receivedAt"
  },
  [INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE]: {
    required: [...COMMON, "conversationRef", "repliedAt"],
    optional: [],
    privacyClass: "pseudonymous",
    aggregateType: INBOX_SOURCE_CONVERSATION_AGGREGATE_TYPE,
    aggregateRef: "conversationRef",
    instant: "repliedAt"
  },
  [INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE]: {
    required: [...COMMON, "contactRef", "action", "occurredAt"],
    optional: [],
    privacyClass: "consent",
    aggregateType: INBOX_SOURCE_CONTACT_AGGREGATE_TYPE,
    aggregateRef: "contactRef",
    instant: "occurredAt"
  },
  [INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE]: {
    required: [...COMMON, "contactRef", "erasedAt"],
    optional: [],
    privacyClass: "pseudonymous",
    aggregateType: INBOX_SOURCE_CONTACT_AGGREGATE_TYPE,
    aggregateRef: "contactRef",
    instant: "erasedAt"
  }
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A reference is a UUID minted at random (version 4) or from a time and random
 * bits (version 7). Name-based versions (3, 5), which could be computed from a
 * number or a provider id, are refused.
 */
const REFERENCE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Only what `Date.toISOString()` writes, from year 1000. `Date` also accepts
// forms PostgreSQL refuses or reads differently (30 February, a +16:00 offset,
// year 0), and the projector casts the stored text to `timestamptz`.
const INSTANT_PATTERN = /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isInboxSourceEventType(eventType: string): boolean {
  return eventType.startsWith(INBOX_SOURCE_EVENT_PREFIX);
}

function uuid(value: unknown): string | null {
  return typeof value === "string" && UUID_PATTERN.test(value)
    ? value.toLowerCase()
    : null;
}

function reference(value: unknown): string | null {
  return typeof value === "string" && REFERENCE_PATTERN.test(value)
    ? value.toLowerCase()
    : null;
}

function instant(value: unknown): Date | null {
  if (typeof value !== "string" || !INSTANT_PATTERN.test(value)) return null;

  const date = new Date(value);

  // The round trip refuses a date that was rolled over.
  return !Number.isNaN(date.getTime()) && date.toISOString() === value
    ? date
    : null;
}

/**
 * Checks one neutral event strictly. An error names FIELDS of the contract only,
 * never a value and never the name of an unknown field, so a text put where it
 * does not belong cannot travel on into a log.
 */
function parseInboxSourceEvent(
  event: InboxSourceEventParts
): InboxSourceParseResult {
  const shape = Object.hasOwn(SHAPES, event.eventType)
    ? SHAPES[event.eventType]
    : undefined;

  if (!shape) {
    return { ok: false, errors: ["unknown inbox source event type."] };
  }

  const payload = event.payload;

  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return { ok: false, errors: ["payload must be a JSON object."] };
  }

  const record = payload as Record<string, unknown>;
  const allowed = [...shape.required, ...shape.optional];
  const errors: string[] = [];
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));

  if (unknown.length > 0) {
    errors.push(`payload has ${unknown.length} field(s) outside the contract.`);
  }

  for (const key of shape.required) {
    if (!Object.hasOwn(record, key)) errors.push(`${key} is required.`);
  }

  if (record.contractVersion !== INBOX_SOURCE_CONTRACT_VERSION) {
    errors.push(`contractVersion must be "${INBOX_SOURCE_CONTRACT_VERSION}".`);
  }

  if (record.privacyClass !== shape.privacyClass) {
    errors.push(`privacyClass must be "${shape.privacyClass}".`);
  }

  const sourceKey =
    typeof record.sourceKey === "string" &&
    INBOX_SOURCE_KEY_PATTERN.test(record.sourceKey) &&
    !RESERVED_INBOX_SOURCE_KEYS.includes(record.sourceKey)
      ? record.sourceKey
      : null;

  if (!sourceKey) {
    errors.push("sourceKey must be a source key that is not reserved.");
  }

  const refs: Record<string, string | null> = {};

  for (const key of ["conversationRef", "contactRef"]) {
    if (!shape.required.includes(key)) continue;

    refs[key] = reference(record[key]);

    if (!refs[key]) errors.push(`${key} must be a version 4 or 7 UUID.`);
  }

  const channelAccountId =
    record.channelAccountId === undefined
      ? null
      : uuid(record.channelAccountId);

  if (record.channelAccountId !== undefined && !channelAccountId) {
    errors.push("channelAccountId must be a UUID when it is present.");
  }

  const at = instant(record[shape.instant]);

  if (!at) {
    errors.push(
      `${shape.instant} must be an instant as Date.toISOString() writes it.`
    );
  }

  if (
    shape.required.includes("action") &&
    record.action !== "opt_in" &&
    record.action !== "opt_out"
  ) {
    errors.push('action must be "opt_in" or "opt_out".');
  }

  if (event.aggregateType !== shape.aggregateType) {
    errors.push(`aggregateType must be "${shape.aggregateType}".`);
  }

  const aggregateRef = refs[shape.aggregateRef];

  if (aggregateRef && event.aggregateId.toLowerCase() !== aggregateRef) {
    errors.push(`aggregateId must be the payload's ${shape.aggregateRef}.`);
  }

  if (errors.length > 0) return { ok: false, errors };

  const key = sourceKey!;

  switch (event.eventType) {
    case INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE:
      return {
        ok: true,
        fact: {
          kind: "interaction",
          sourceKey: key,
          conversationRef: refs.conversationRef!,
          contactRef: refs.contactRef!,
          channelAccountId,
          receivedAt: at!
        }
      };
    case INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE:
      return {
        ok: true,
        fact: {
          kind: "reply",
          sourceKey: key,
          conversationRef: refs.conversationRef!,
          repliedAt: at!
        }
      };
    case INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE:
      return {
        ok: true,
        fact: {
          kind: "consent",
          sourceKey: key,
          contactRef: refs.contactRef!,
          action: record.action as "opt_in" | "opt_out",
          occurredAt: at!
        }
      };
    default:
      return {
        ok: true,
        fact: {
          kind: "erasure",
          sourceKey: key,
          contactRef: refs.contactRef!,
          erasedAt: at!
        }
      };
  }
}

/**
 * What the outbox refuses about the SHAPE of an event, before it is stored.
 * Deliberately returns no fact: reading is `readInboxSourceEvent`.
 */
export function inboxSourceShapeErrors(event: InboxSourceEventParts): string[] {
  const parsed = parseInboxSourceEvent(event);

  return parsed.ok ? [] : parsed.errors;
}

export class InvalidInboxSourceEventError extends Error {
  constructor(errors: string[]) {
    super(`Invalid inbox source event: ${errors.join(" ")}`);
    this.name = "InvalidInboxSourceEventError";
  }
}

/** What a source module hands to the domain-event outbox. */
export type InboxSourceEventAppend = {
  eventType: string;
  eventVersion: string;
  aggregateType: string;
  aggregateId: string;
  producerModule: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
};

/**
 * Builds the outbox input of one neutral event from a typed fact. The payload is
 * assembled field by field (nothing of the input is spread into it) and then
 * read back with `parseInboxSourceEvent`, so what is built is what is accepted.
 */
export function buildInboxSourceEvent(
  producerModule: string,
  fact: InboxSourceFact
): InboxSourceEventAppend {
  const lower = (value: string) => value.toLowerCase();
  let eventType: string;
  let privacyClass: Shape["privacyClass"] = "pseudonymous";
  let fields: Record<string, unknown>;
  let aggregateId: string;
  let at: Date;

  switch (fact.kind) {
    case "interaction":
      eventType = INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE;
      aggregateId = lower(fact.conversationRef);
      at = fact.receivedAt;
      fields = {
        conversationRef: aggregateId,
        contactRef: lower(fact.contactRef),
        ...(fact.channelAccountId === null
          ? {}
          : { channelAccountId: lower(fact.channelAccountId) })
      };
      break;
    case "reply":
      eventType = INBOX_SOURCE_REPLY_RECORDED_EVENT_TYPE;
      aggregateId = lower(fact.conversationRef);
      at = fact.repliedAt;
      fields = { conversationRef: aggregateId };
      break;
    case "consent":
      eventType = INBOX_SOURCE_CONSENT_CHANGED_EVENT_TYPE;
      privacyClass = "consent";
      aggregateId = lower(fact.contactRef);
      at = fact.occurredAt;
      fields = { contactRef: aggregateId, action: fact.action };
      break;
    case "erasure":
      eventType = INBOX_SOURCE_CONTACT_ERASED_EVENT_TYPE;
      aggregateId = lower(fact.contactRef);
      at = fact.erasedAt;
      fields = { contactRef: aggregateId };
      break;
  }

  const shape = SHAPES[eventType]!;
  const event: InboxSourceEventAppend = {
    eventType,
    eventVersion: INBOX_SOURCE_EVENT_VERSION,
    aggregateType: shape.aggregateType,
    aggregateId,
    producerModule,
    payload: {
      contractVersion: INBOX_SOURCE_CONTRACT_VERSION,
      privacyClass,
      sourceKey: fact.sourceKey,
      ...fields,
      // An invalid Date has no ISO form; the parser then refuses the empty word.
      [shape.instant]: Number.isNaN(at.getTime()) ? "" : at.toISOString()
    },
    occurredAt: at
  };
  const parsed = parseInboxSourceEvent(event);

  if (!parsed.ok) throw new InvalidInboxSourceEventError(parsed.errors);

  return event;
}

type ModuleWithSources = {
  key: string;
  inboxConversationSources?: readonly ModuleInboxConversationSource[];
};

/**
 * Reads a stored neutral event. It is believed only when its shape is right,
 * its source is declared and its `producerModule` is the module that declares
 * that source.
 */
export function readInboxSourceEvent(
  modules: readonly ModuleWithSources[],
  event: InboxSourceEnvelope
): InboxSourceReadResult {
  const parsed = parseInboxSourceEvent(event);

  if (!parsed.ok) {
    return { ok: false, reason: "invalid", errors: parsed.errors };
  }

  const owner = modules.find((module) =>
    (module.inboxConversationSources ?? []).some(
      (source) => source.sourceKey === parsed.fact.sourceKey
    )
  );

  if (!owner) {
    return {
      ok: false,
      reason: "unknown_source",
      errors: ["the source is not declared."]
    };
  }

  if (owner.key !== event.producerModule) {
    return {
      ok: false,
      reason: "foreign_producer",
      errors: ["the source is declared by another module."]
    };
  }

  return parsed;
}
