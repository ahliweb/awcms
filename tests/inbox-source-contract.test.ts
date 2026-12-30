/**
 * The contract of the inbox conversation sources other modules own (Issue
 * #2322, ADR-0206): closed body-free events, source ownership and the
 * descriptor declaration. No database.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { validateInboxConversationSourceDeclarations } from "../src/modules/_shared/extension-point-declarations";
import {
  buildInboxSourceEvent,
  INBOX_SOURCE_EVENT_TYPES,
  INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE,
  INBOX_SOURCE_KEY_PATTERN,
  inboxSourceShapeErrors,
  InvalidInboxSourceEventError,
  readInboxSourceEvent,
  type InboxSourceFact
} from "../src/modules/_shared/inbox-source-contract";
import type { ModuleDescriptor } from "../src/modules/_shared/module-contract";
import { listModules } from "../src/modules";
import { newsletterModule } from "../src/modules/newsletter/module";
import { omnichannelInboxModule } from "../src/modules/omnichannel-inbox/module";

const CONVERSATION = "a2322000-0000-4000-8000-000000000001";
const CONTACT = "a2322000-0000-4000-8000-000000000002";
const ACCOUNT = "a2322000-0000-4000-8000-000000000003";
const AT = new Date("2026-12-29T03:04:05.000Z");
const PLANTED = "planted-2322-value";

const INTERACTION = {
  kind: "interaction",
  sourceKey: "sample_chat",
  conversationRef: CONVERSATION,
  contactRef: CONTACT,
  channelAccountId: ACCOUNT,
  receivedAt: AT
} satisfies InboxSourceFact;

const FACTS: InboxSourceFact[] = [
  INTERACTION,
  { ...INTERACTION, channelAccountId: null },
  {
    kind: "reply",
    sourceKey: "sample_chat",
    conversationRef: CONVERSATION,
    repliedAt: AT
  },
  {
    kind: "consent",
    sourceKey: "sample_chat",
    contactRef: CONTACT,
    action: "opt_out",
    occurredAt: AT
  },
  {
    kind: "erasure",
    sourceKey: "sample_chat",
    contactRef: CONTACT,
    erasedAt: AT
  }
];

/** The reference publisher: a module of the app that owns one source. */
function sourceModule(
  overrides: Partial<ModuleDescriptor> = {}
): ModuleDescriptor {
  return {
    ...newsletterModule,
    key: "sample_chat_app",
    dependencies: ["domain_event_runtime"],
    events: { publishes: [INBOX_SOURCE_INTERACTION_RECEIVED_EVENT_TYPE] },
    inboxConversationSources: [
      { sourceKey: "sample_chat", label: "Sample chat", description: "A test." }
    ],
    ...overrides
  };
}

describe("neutral inbox source events", () => {
  test("every fact builds into an event that reads back as the same fact", () => {
    for (const fact of FACTS) {
      const event = buildInboxSourceEvent("sample_chat_app", fact);

      expect(readInboxSourceEvent([sourceModule()], event)).toEqual({
        ok: true,
        fact
      });
      expect(event.producerModule).toBe("sample_chat_app");
    }

    expect(
      new Set(FACTS.map((fact) => buildInboxSourceEvent("m", fact).eventType))
        .size
    ).toBe(INBOX_SOURCE_EVENT_TYPES.length);
  });

  test("the builder copies no field the contract does not name", () => {
    const event = buildInboxSourceEvent("sample_chat_app", {
      ...INTERACTION,
      body: PLANTED
    } as InboxSourceFact);

    expect(JSON.stringify(event)).not.toContain(PLANTED);
  });

  test("a field outside the contract is refused without repeating it", () => {
    const event = buildInboxSourceEvent("sample_chat_app", INTERACTION);

    for (const payload of [
      { ...event.payload, body: PLANTED },
      { ...event.payload, [PLANTED]: true },
      { ...event.payload, contactRef: PLANTED },
      { ...event.payload, sourceKey: `${PLANTED}!` },
      { ...event.payload, receivedAt: PLANTED }
    ]) {
      const errors = inboxSourceShapeErrors({ ...event, payload });

      expect(errors).not.toEqual([]);
      expect(errors.join()).not.toContain(PLANTED);
    }
  });

  test("a built-in channel, a wrong aggregate and a bad instant are refused", () => {
    for (const sourceKey of ["telegram", "website", "a", "Chat"]) {
      expect(() =>
        buildInboxSourceEvent("m", { ...INTERACTION, sourceKey })
      ).toThrow(InvalidInboxSourceEventError);
    }

    expect(() =>
      buildInboxSourceEvent("m", {
        ...INTERACTION,
        receivedAt: new Date("nonsense")
      })
    ).toThrow(InvalidInboxSourceEventError);

    const event = buildInboxSourceEvent("m", INTERACTION);

    for (const wrong of [
      { ...event, aggregateId: CONTACT },
      { ...event, aggregateType: "other.thing" },
      { ...event, eventType: "toString" }
    ]) {
      expect(inboxSourceShapeErrors(wrong)).not.toEqual([]);
    }
  });

  test("an instant is accepted only as toISOString() writes it", () => {
    const event = buildInboxSourceEvent("m", INTERACTION);
    const errorsFor = (receivedAt: string) =>
      inboxSourceShapeErrors({
        ...event,
        payload: { ...event.payload, receivedAt }
      });

    expect(errorsFor("2026-12-29T03:04:05.000Z")).toEqual([]);

    for (const wrong of [
      "2026-02-30T03:04:05.000Z",
      "2026-12-29T24:00:00.000Z",
      "2026-12-29T03:04:05.000+16:00",
      "2026-12-29T03:04:05.000+07:00",
      "2026-12-29T03:04:05Z",
      "2026-12-29T03:04:05.000000Z",
      "0000-01-01T00:00:00.000Z",
      "+010000-01-01T00:00:00.000Z"
    ]) {
      expect(errorsFor(wrong)).not.toEqual([]);
    }
  });

  test("a reference is a lower-cased version 4 or 7 UUID", () => {
    const upper = buildInboxSourceEvent("m", {
      ...INTERACTION,
      conversationRef: CONVERSATION.toUpperCase(),
      contactRef: CONTACT.toUpperCase()
    });

    expect(upper.aggregateId).toBe(CONVERSATION);
    expect(upper.payload.contactRef).toBe(CONTACT);
    expect(() =>
      buildInboxSourceEvent("m", {
        ...INTERACTION,
        contactRef: "a2322000-0000-7000-8000-000000000002"
      })
    ).not.toThrow();
    // Version 5 is name-based: it could be computed from a phone number.
    expect(() =>
      buildInboxSourceEvent("m", {
        ...INTERACTION,
        contactRef: "a2322000-0000-5000-8000-000000000002"
      })
    ).toThrow(InvalidInboxSourceEventError);
  });

  test("only the declaring module is believed for a source", () => {
    const modules = [...listModules(), sourceModule()];
    const read = (producerModule: string, sourceKey = "sample_chat") => {
      const result = readInboxSourceEvent(
        modules,
        buildInboxSourceEvent(producerModule, { ...INTERACTION, sourceKey })
      );

      return result.ok ? null : result.reason;
    };

    expect(read("sample_chat_app")).toBeNull();
    expect(read("newsletter")).toBe("foreign_producer");
    expect(read("sample_chat_app", "other_chat")).toBe("unknown_source");
  });
});

describe("inbox source declarations", () => {
  const refused = (modules: ModuleDescriptor[]) =>
    validateInboxConversationSourceDeclarations(modules).map(
      (issue) => issue.message
    );

  test("the registry and the reference publisher are accepted", () => {
    expect(refused([...listModules(), sourceModule()])).toEqual([]);
  });

  test("a reserved, malformed or repeated key is refused", () => {
    const declare = (sourceKey: string) =>
      sourceModule({
        inboxConversationSources: [
          { sourceKey, label: "Chat", description: "A test." }
        ]
      });

    expect(refused([declare("telegram")]).join()).toContain("inbox itself");
    expect(refused([declare("No Spaces")]).join()).toContain("snake case");
    expect(
      refused([sourceModule(), sourceModule({ key: "second_app" })]).join()
    ).toContain("also declared");
  });

  test("a malformed channel provider is refused", () => {
    const module = sourceModule({
      inboxConversationSources: [
        {
          sourceKey: "sample_chat",
          label: "Chat",
          description: "A test.",
          channelProviders: ["Not A Provider"]
        }
      ]
    });

    expect(refused([module]).join()).toContain("channel provider");
  });

  test("a module that cannot publish for its source is refused", () => {
    expect(refused([sourceModule({ dependencies: [] })]).join()).toContain(
      "domain_event_runtime"
    );
    expect(refused([sourceModule({ events: undefined })]).join()).toContain(
      "events.publishes"
    );
  });

  test("the inbox names the four types and declares no source of its own", () => {
    for (const eventType of INBOX_SOURCE_EVENT_TYPES) {
      expect(omnichannelInboxModule.events?.publishes).toContain(eventType);
    }

    expect(omnichannelInboxModule.inboxConversationSources).toBeUndefined();
  });

  test("the database checks the same key shape (sql/1232)", () => {
    const sql = readFileSync(
      new URL(
        "../sql/1232_awcms_inbox_conversation_sources.sql",
        import.meta.url
      ),
      "utf8"
    );

    expect(sql).toContain(`source_kind ~ '${INBOX_SOURCE_KEY_PATTERN.source}'`);
  });
});
