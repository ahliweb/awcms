/**
 * The decision core of the `inbound_message` intake (Issue #1674; owner decision
 * of 16 December 2026). No database.
 *
 * The happy path is built by the PRODUCER's own payload builder
 * (`buildInteractionReceivedPayload`), so a change to the event contract that
 * this module does not follow turns these tests red instead of silently turning
 * every message into a refusal.
 *
 * What is proven, each by a breakage that turns it red: the event must be the
 * registered type, version and producer; only a `message` creates a lead (never
 * a `/start`, never a membership update, whatever the rule says); a rule decides
 * (no rule, a disabled rule, another account's rule create nothing); the key is
 * `(account, contact)` and never the update id; the legal basis is the RULE's; no
 * identifier of the payload reaches the plan; the rule input is validated per
 * source kind.
 */
import { describe, expect, test } from "bun:test";

import {
  TELEGRAM_ENGAGEMENT_EVENT_VERSION,
  TELEGRAM_ENGAGEMENT_INTERACTION_RECEIVED_EVENT_TYPE,
  TELEGRAM_ENGAGEMENT_MODULE_KEY
} from "../src/modules/telegram-engagement/domain/telegram-engagement-constants";
import { buildInteractionReceivedPayload } from "../src/modules/telegram-engagement/domain/telegram-engagement-events";
import {
  INBOUND_MESSAGE_RULE_KINDS,
  TELEGRAM_ENGAGEMENT_PRODUCER_MODULE,
  TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import { maskInboundTouchKey } from "../src/modules/crm-leads/application/lead-directory";
import { validateUpsertIntakeRule } from "../src/modules/crm-leads/domain/crm-leads-validation";
import { handleTelegramInteractionReceived } from "../src/modules/crm-leads/application/inbound-message-intake-consumer";
import {
  parseTelegramInteraction,
  planInboundMessageLead,
  type InboundMessageRule,
  type TelegramInteractionEvent
} from "../src/modules/crm-leads/domain/inbound-message-intake";

const TENANT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = new Date("2026-12-16T03:10:00.000Z");
const ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONTACT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PIPELINE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const facts = {
  channelAccountId: ACCOUNT,
  contactId: CONTACT,
  updateId: 424242,
  eventKind: "message" as const,
  contentKinds: ["text" as const],
  forwarded: false,
  occurredAt: new Date("2026-12-16T03:00:00.000Z"),
  receivedAt: new Date("2026-12-16T03:00:01.000Z"),
  correlationId: "11111111-1111-4111-8111-111111111111",
  privacyClass: "conversation_meta" as const
};

const event = (
  payload: Record<string, unknown> = buildInteractionReceivedPayload(facts),
  patch: Partial<TelegramInteractionEvent> = {}
): TelegramInteractionEvent => ({
  eventType: TELEGRAM_ENGAGEMENT_INTERACTION_RECEIVED_EVENT_TYPE,
  eventVersion: TELEGRAM_ENGAGEMENT_EVENT_VERSION,
  producerModule: TELEGRAM_ENGAGEMENT_MODULE_KEY,
  payload,
  ...patch
});

const rule = (patch: Partial<InboundMessageRule> = {}): InboundMessageRule => ({
  tenantId: TENANT,
  accountId: ACCOUNT,
  pipelineId: PIPELINE,
  kinds: ["message"],
  legalBasis: "legitimate_interest",
  enabled: true,
  ...patch
});

const planFor = (
  ev: TelegramInteractionEvent,
  r: InboundMessageRule | null,
  context: { tenantId?: string; now?: Date } = {}
) => planInboundMessageLead(ev, r, { tenantId: TENANT, now: NOW, ...context });

describe("the literals this module reads match the producer's contract", () => {
  test("event type, producer and version are the producer's own", () => {
    expect(TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE).toBe(
      TELEGRAM_ENGAGEMENT_INTERACTION_RECEIVED_EVENT_TYPE
    );
    expect(TELEGRAM_ENGAGEMENT_PRODUCER_MODULE).toBe(
      TELEGRAM_ENGAGEMENT_MODULE_KEY
    );
    expect(TELEGRAM_ENGAGEMENT_EVENT_VERSION).toBe("1.0");
  });

  test("a lead can be made from a message and from nothing else", () => {
    expect([...INBOUND_MESSAGE_RULE_KINDS]).toEqual(["message"]);
  });
});

describe("planInboundMessageLead: a rule decides", () => {
  test("an enabled rule creates the lead in the rule's pipeline, keyed by account and contact", () => {
    const plan = planFor(event(), rule());

    expect(plan.outcome).toBe("create");

    if (plan.outcome === "create") {
      expect(plan.pipelineId).toBe(PIPELINE);
      expect(plan.touch).toEqual({
        kind: "inbound_message",
        channelAccountId: ACCOUNT,
        externalEventId: CONTACT,
        legalBasis: "legitimate_interest"
      });
    }
  });

  test("the key is the contact, not the update: two messages plan the same key", () => {
    const first = planFor(event(), rule());
    const second = planFor(
      event(buildInteractionReceivedPayload({ ...facts, updateId: 999 })),
      rule()
    );

    expect(first).toEqual(second);
  });

  test("no rule, a disabled rule and another account's rule create nothing", () => {
    expect(planFor(event(), null)).toEqual({
      outcome: "skip",
      reason: "no_rule"
    });
    expect(planFor(event(), rule({ enabled: false }))).toEqual({
      outcome: "skip",
      reason: "rule_disabled"
    });
    expect(
      planFor(
        event(),
        rule({ accountId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" })
      )
    ).toEqual({ outcome: "skip", reason: "no_rule" });
    expect(
      planFor(
        event(),
        rule({ tenantId: "ffffffff-ffff-4fff-8fff-ffffffffffff" })
      )
    ).toEqual({ outcome: "skip", reason: "no_rule" });
  });

  test("an enabled rule without a stated legal basis creates nothing", () => {
    expect(
      planFor(event(), rule({ legalBasis: "not_stated" as never }))
    ).toEqual({ outcome: "skip", reason: "rule_without_legal_basis" });
  });

  test("a rule that does not name `message` creates nothing", () => {
    expect(planFor(event(), rule({ kinds: [] }))).toEqual({
      outcome: "skip",
      reason: "kind_not_ruled"
    });
  });

  test("a /start (command) and a membership update create nothing, whatever the rule says", () => {
    for (const eventKind of ["command", "membership"] as const) {
      expect(
        planFor(
          event(buildInteractionReceivedPayload({ ...facts, eventKind })),
          rule()
        )
      ).toEqual({ outcome: "skip", reason: "kind_not_ruled" });
    }
  });

  test("the legal basis is the rule's, whatever the event says", () => {
    const plan = planFor(
      event({
        ...buildInteractionReceivedPayload(facts),
        legalBasis: "consent"
      }),
      rule({ legalBasis: "contract_steps" })
    );

    expect(plan.outcome === "create" && plan.touch.legalBasis).toBe(
      "contract_steps"
    );
  });

  test("no identifier or content of the payload reaches the plan", () => {
    const plan = planFor(
      event({
        ...buildInteractionReceivedPayload(facts),
        text: "hello, I am Prospect Privatename",
        username: "privatename",
        phone: "+620000000"
      }),
      rule()
    );

    expect(JSON.stringify(plan).toLowerCase()).not.toContain("privatename");
    expect(JSON.stringify(plan)).not.toContain("+620000000");
  });
});

describe("the event is refused, never planned, when it is not the producer's", () => {
  test("another event type is ignored; another producer is forged", () => {
    expect(
      planFor(event(undefined, { eventType: "awcms.other.event" }), rule())
    ).toEqual({ outcome: "refuse", reason: "ignored" });
    expect(
      planFor(event(undefined, { producerModule: "omnichannel_inbox" }), rule())
    ).toEqual({ outcome: "refuse", reason: "forged" });
  });

  test("a wrong version, a missing payload and a wrong contract are malformed", () => {
    expect(planFor(event(undefined, { eventVersion: "2.0" }), rule())).toEqual({
      outcome: "refuse",
      reason: "malformed"
    });
    expect(planFor(event(undefined, { payload: null }), rule())).toEqual({
      outcome: "refuse",
      reason: "malformed"
    });

    const base = buildInteractionReceivedPayload(facts);

    for (const bad of [
      { contractVersion: "2" },
      { provider: "whatsapp" },
      { provenance: "none" },
      { channelAccountId: "not-a-uuid" },
      { conversationRef: "not-a-uuid" },
      { senderRef: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
      { eventKind: "reaction" },
      { providerEventId: "12a" },
      { providerEventId: "1234567890123456789" },
      { providerEventId: 42 },
      { occurredAt: "yesterday" },
      { occurredAt: "1899-12-31T00:00:00.000Z" },
      { receivedAt: "2027-01-01T00:00:00.000Z" }
    ]) {
      expect(
        parseTelegramInteraction(event({ ...base, ...bad }), NOW),
        JSON.stringify(bad)
      ).toEqual({ outcome: "refuse", reason: "malformed" });
    }
  });

  test("an accepted event yields ids only", () => {
    const parsed = parseTelegramInteraction(event(), NOW);

    expect(parsed).toEqual({
      outcome: "parsed",
      interaction: {
        eventKind: "message",
        accountId: ACCOUNT,
        contactRef: CONTACT,
        updateId: "424242"
      }
    });
  });
});

describe("handleTelegramInteractionReceived reaches the database for nothing it can decide itself", () => {
  const noDatabase = new Proxy(
    {},
    {
      get() {
        throw new Error("the database must not be reached");
      }
    }
  ) as never;
  const delivery = {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    eventType: TELEGRAM_ENGAGEMENT_INTERACTION_RECEIVED_EVENT_TYPE,
    eventVersion: "1.0",
    aggregateType: "telegram_engagement.contact",
    aggregateId: CONTACT,
    orderKey: "k",
    correlationId: null,
    causationId: null,
    producerModule: "omnichannel_inbox",
    eventSequence: "1",
    payload: buildInteractionReceivedPayload({
      ...facts,
      occurredAt: new Date(Date.now() - 60_000),
      receivedAt: new Date()
    }),
    occurredAt: new Date(),
    recordedAt: new Date()
  };

  test("the deployment switch off, a forged, a malformed and a /start event never reach the database", async () => {
    const saved = process.env.CRM_LEADS_ENABLED;

    try {
      delete process.env.CRM_LEADS_ENABLED;
      expect(
        await handleTelegramInteractionReceived(noDatabase, TENANT, {
          ...delivery,
          producerModule: "telegram_engagement"
        })
      ).toEqual({ handled: false, reason: "inactive" });

      process.env.CRM_LEADS_ENABLED = "true";
      expect(
        await handleTelegramInteractionReceived(noDatabase, TENANT, delivery)
      ).toEqual({ handled: false, reason: "forged" });
      expect(
        await handleTelegramInteractionReceived(noDatabase, TENANT, {
          ...delivery,
          producerModule: "telegram_engagement",
          payload: { contractVersion: "2" }
        })
      ).toEqual({ handled: false, reason: "malformed" });
      expect(
        await handleTelegramInteractionReceived(noDatabase, TENANT, {
          ...delivery,
          eventType: "awcms.other.event"
        })
      ).toEqual({ handled: false, reason: "ignored" });
      expect(
        await handleTelegramInteractionReceived(noDatabase, TENANT, {
          ...delivery,
          producerModule: "telegram_engagement",
          payload: buildInteractionReceivedPayload({
            ...facts,
            eventKind: "command",
            occurredAt: new Date(Date.now() - 60_000),
            receivedAt: new Date()
          })
        })
      ).toEqual({ handled: true, outcome: "kind_not_ruled", leadId: null });
    } finally {
      if (saved === undefined) delete process.env.CRM_LEADS_ENABLED;
      else process.env.CRM_LEADS_ENABLED = saved;
    }
  });
});

describe("validateUpsertIntakeRule per source kind", () => {
  const base = {
    sourceRef: ACCOUNT,
    pipelineId: PIPELINE,
    legalBasis: "legitimate_interest"
  };

  test("an inbound_message rule names exactly `message`", () => {
    const ok = validateUpsertIntakeRule({
      ...base,
      sourceKind: "inbound_message",
      kinds: ["message"]
    });

    expect(ok).toMatchObject({
      valid: true,
      value: {
        sourceKind: "inbound_message",
        kinds: ["message"],
        enabled: false
      }
    });

    for (const kinds of [["lead"], ["contact"], ["message", "lead"], []]) {
      expect(
        validateUpsertIntakeRule({
          ...base,
          sourceKind: "inbound_message",
          kinds
        }).valid,
        JSON.stringify(kinds)
      ).toBe(false);
    }
  });

  test("a website_form rule still names lead / contact and never `message`", () => {
    expect(
      validateUpsertIntakeRule({
        ...base,
        sourceKind: "website_form",
        kinds: ["lead", "contact"]
      }).valid
    ).toBe(true);
    expect(
      validateUpsertIntakeRule({
        ...base,
        sourceKind: "website_form",
        kinds: ["message"]
      }).valid
    ).toBe(false);
  });

  test("an unknown source kind, and the other kinds' source kinds, are refused", () => {
    for (const sourceKind of ["manual", "import", "api", "whatsapp"]) {
      expect(
        validateUpsertIntakeRule({ ...base, sourceKind, kinds: ["message"] })
          .valid,
        sourceKind
      ).toBe(false);
    }
  });

  test("an enabled inbound rule must state a legal basis", () => {
    expect(
      validateUpsertIntakeRule({
        ...base,
        sourceKind: "inbound_message",
        kinds: ["message"],
        legalBasis: "not_stated",
        enabled: true
      }).valid
    ).toBe(false);
  });
});

describe("maskInboundTouchKey", () => {
  const touch = (sourceKind: string, externalEventId: unknown) => ({
    id: "t1",
    sourceKind,
    externalEventId,
    legalBasis: "legitimate_interest"
  });

  test("masks the contact reference of an inbound_message touch, all but the last four characters", () => {
    const masked = maskInboundTouchKey(touch("inbound_message", CONTACT));

    expect(masked.externalEventId).toBe(
      `${"*".repeat(CONTACT.length - 4)}${CONTACT.slice(-4)}`
    );
    expect(JSON.stringify(masked)).not.toContain(CONTACT);
    expect(masked.id).toBe("t1");
  });

  test("leaves every other kind's key, and a touch without a key, unchanged", () => {
    for (const kind of ["website_form", "import", "manual", "api"]) {
      expect(
        maskInboundTouchKey(touch(kind, "evt-12345")).externalEventId
      ).toBe("evt-12345");
    }

    expect(
      maskInboundTouchKey(touch("inbound_message", null)).externalEventId
    ).toBeNull();
  });
});
