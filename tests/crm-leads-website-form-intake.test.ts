/**
 * The decision core of the `website_form` intake (Issue #1674). No database.
 *
 * The happy path is built by the PRODUCER's own payload builder
 * (`buildSubmissionReceivedPayload`), so a change to the event contract that
 * this module does not follow turns these tests red instead of silently turning
 * every submission into a refusal.
 *
 * What is proven, each by a breakage that turns it red: the event must be the
 * registered type, version and producer; a rule decides (no rule, a disabled
 * rule and an unnamed kind create nothing; `interaction` never creates a lead);
 * the key is `(source, submission)` and never the client's event id; the legal
 * basis is the RULE's; no identifier of the payload reaches the plan.
 */
import { describe, expect, test } from "bun:test";

import { buildSubmissionReceivedPayload } from "../src/modules/website-engagement/domain/engagement-events";
import {
  WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE as PRODUCER_EVENT_TYPE,
  WEBSITE_ENGAGEMENT_EVENT_VERSION
} from "../src/modules/website-engagement/domain/website-engagement-constants";
import {
  WEBSITE_ENGAGEMENT_PRODUCER_MODULE,
  WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE,
  WEBSITE_FORM_LEAD_KINDS
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import { handleWebsiteSubmissionReceived } from "../src/modules/crm-leads/application/website-form-intake-consumer";
import {
  planWebsiteFormLead,
  type WebsiteFormRule,
  type WebsiteSubmissionEvent
} from "../src/modules/crm-leads/domain/website-form-intake";

const TENANT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = new Date("2026-12-01T03:10:00.000Z");
const SOURCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUBMISSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PIPELINE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const facts = {
  submissionId: SUBMISSION,
  sourceId: SOURCE,
  sourceCode: "main-site",
  clientEventId: "client-chosen-id-1",
  kind: "lead" as const,
  interactionType: null,
  topic: null,
  locale: "id",
  occurredAt: new Date("2026-12-01T03:00:00.000Z"),
  receivedAt: new Date("2026-12-01T03:00:01.000Z"),
  originHost: "www.example.test",
  originVia: "origin" as const,
  challenge: "turnstile_verified" as const,
  consent: {
    mode: "consent" as const,
    purposes: ["respond_to_inquiry" as const],
    copyVersion: "v1",
    pagePath: "/contact",
    consentAt: new Date("2026-12-01T03:00:00.000Z")
  },
  attribution: {
    landingPath: "/promo",
    referrerHost: "search.example.test",
    utmSource: "newsletter",
    utmMedium: "email",
    utmCampaign: "spring",
    utmTerm: null,
    utmContent: null
  },
  identifiers: ["email" as const],
  privacyClass: "personal" as const
};

const event = (
  payload: Record<string, unknown> = buildSubmissionReceivedPayload(facts),
  patch: Partial<WebsiteSubmissionEvent> = {}
): WebsiteSubmissionEvent => ({
  eventType: PRODUCER_EVENT_TYPE,
  eventVersion: WEBSITE_ENGAGEMENT_EVENT_VERSION,
  producerModule: "website_engagement",
  payload,
  ...patch
});

const planFor = (
  ev: WebsiteSubmissionEvent,
  r: WebsiteFormRule | null,
  context: {
    tenantId?: string;
    now?: Date;
    consentMode?: string | null;
  } = {}
) => planWebsiteFormLead(ev, r, { tenantId: TENANT, now: NOW, ...context });

const rule = (patch: Partial<WebsiteFormRule> = {}): WebsiteFormRule => ({
  tenantId: TENANT,
  sourceId: SOURCE,
  pipelineId: PIPELINE,
  kinds: ["lead"],
  legalBasis: "legitimate_interest",
  enabled: true,
  ...patch
});

describe("the literals this module reads match the producer's contract", () => {
  test("event type, producer and version are the producer's own", () => {
    expect(WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE).toBe(
      PRODUCER_EVENT_TYPE
    );
    expect(WEBSITE_ENGAGEMENT_PRODUCER_MODULE).toBe("website_engagement");
    expect(WEBSITE_ENGAGEMENT_EVENT_VERSION).toBe("1.0");
  });

  test("a lead can be made from a lead or a contact, never an interaction", () => {
    expect([...WEBSITE_FORM_LEAD_KINDS]).toEqual(["lead", "contact"]);
  });
});

describe("planWebsiteFormLead: a rule decides", () => {
  test("an enabled rule that names the kind creates the lead in the rule's pipeline", () => {
    const plan = planFor(event(), rule());

    expect(plan.outcome).toBe("create");

    if (plan.outcome === "create") {
      expect(plan.pipelineId).toBe(PIPELINE);
      expect(plan.touch).toEqual({
        kind: "website_form",
        channelAccountId: SOURCE,
        externalEventId: SUBMISSION,
        utmSource: "newsletter",
        utmMedium: "email",
        utmCampaign: "spring",
        landingPath: "/promo",
        referrerHost: "search.example.test",
        legalBasis: "legitimate_interest",
        occurredAt: facts.occurredAt
      });
    }
  });

  test("no rule, a disabled rule and the rule of ANOTHER source create nothing", () => {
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
        rule({ sourceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" })
      )
    ).toEqual({ outcome: "skip", reason: "no_rule" });
  });

  test("a kind the rule does not name creates nothing; `contact` only when named", () => {
    const contact = buildSubmissionReceivedPayload({
      ...facts,
      kind: "contact"
    });

    expect(planFor(event(contact), rule()).outcome).toBe("skip");
    expect(
      planFor(event(contact), rule({ kinds: ["lead", "contact"] })).outcome
    ).toBe("create");
  });

  test("an interaction never creates a lead, even under a rule that (wrongly) names it", () => {
    const interaction = buildSubmissionReceivedPayload({
      ...facts,
      kind: "interaction",
      interactionType: null,
      identifiers: []
    });

    expect(
      planFor(
        event(interaction),
        rule({ kinds: ["lead", "contact", "interaction"] as never })
      )
    ).toEqual({ outcome: "skip", reason: "kind_not_ruled" });
  });
});

describe("planWebsiteFormLead: the key, the basis and what is never copied", () => {
  test("the key is (source, submission): the client's event id is not in it", () => {
    const a = planFor(event(), rule());
    const b = planFor(
      event(
        buildSubmissionReceivedPayload({
          ...facts,
          clientEventId: "a-completely-different-client-id"
        })
      ),
      rule()
    );

    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toContain("client-chosen-id-1");
  });

  test("the key is lower-cased so one submission is one key", () => {
    const upper = buildSubmissionReceivedPayload({
      ...facts,
      submissionId: SUBMISSION.toUpperCase(),
      sourceId: SOURCE.toUpperCase()
    });
    const plan = planFor(event(upper), rule());

    expect(plan.outcome).toBe("create");

    if (plan.outcome === "create") {
      expect(plan.touch.externalEventId).toBe(SUBMISSION);
      expect(plan.touch.channelAccountId).toBe(SOURCE);
    }
  });

  test("the legal basis is the RULE's, whatever the visitor's consent says", () => {
    const marketing = buildSubmissionReceivedPayload({
      ...facts,
      consent: { ...facts.consent, purposes: ["marketing_follow_up"] }
    });
    const plan = planFor(
      event(marketing),
      rule({ legalBasis: "contract_steps" })
    );

    expect(plan.outcome === "create" && plan.touch.legalBasis).toBe(
      "contract_steps"
    );
  });

  test("a rule that states consent makes no lead from a submission that saw a notice; another basis does (#2379)", () => {
    const basis = (legalBasis: WebsiteFormRule["legalBasis"]) =>
      planFor(event(), rule({ legalBasis }), { consentMode: "notice" });

    expect(basis("consent")).toEqual({
      outcome: "skip",
      reason: "notice_is_not_consent"
    });
    expect(basis("contract_steps").outcome).toBe("create");

    // A row from before the setting has no mode; it was a consent.
    for (const consentMode of ["consent", null, undefined]) {
      expect(
        planFor(event(), rule({ legalBasis: "consent" }), { consentMode })
          .outcome
      ).toBe("create");
    }
  });

  test("an identifier smuggled into the payload never reaches the plan", () => {
    const polluted = {
      ...buildSubmissionReceivedPayload(facts),
      name: "Ada Lovelace",
      email: "ada.private@example.test",
      phone: "+628123456789",
      message: "call me"
    };
    const text = JSON.stringify(planFor(event(polluted), rule()));

    for (const secret of ["Ada", "ada.private", "628123456789", "call me"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("attribution that does not fit its shape is dropped, not echoed and not refused", () => {
    const hostile = buildSubmissionReceivedPayload({
      ...facts,
      attribution: {
        ...facts.attribution,
        landingPath: "/path?token=1",
        referrerHost: "Not A Host!",
        utmSource: "<script>alert(1)</script>"
      }
    });
    const plan = planFor(event(hostile), rule());

    expect(plan.outcome).toBe("create");

    if (plan.outcome === "create") {
      expect(plan.touch.landingPath).toBeNull();
      expect(plan.touch.referrerHost).toBeNull();
      expect(plan.touch.utmSource).toBeNull();
      expect(plan.touch.utmMedium).toBe("email");
    }
  });

  test("a payload without attribution still creates the lead", () => {
    const payload = buildSubmissionReceivedPayload(facts);
    delete payload.attribution;

    const plan = planFor(event(payload), rule());

    expect(plan.outcome).toBe("create");
    expect(plan.outcome === "create" && plan.touch.landingPath).toBeNull();
  });
});

describe("planWebsiteFormLead: the rule's tenant, legal basis and the bounds of the event (audit LOWs of #1911)", () => {
  test("a rule of another tenant, and an enabled rule with no stated legal basis, create nothing", () => {
    expect(
      planFor(
        event(),
        rule({ tenantId: "ffffffff-ffff-4fff-8fff-ffffffffffff" })
      )
    ).toEqual({ outcome: "skip", reason: "no_rule" });
    expect(
      planFor(event(), rule(), {
        tenantId: "ffffffff-ffff-4fff-8fff-ffffffffffff"
      })
    ).toEqual({
      outcome: "skip",
      reason: "no_rule"
    });
    expect(
      planFor(event(), rule({ legalBasis: "not_stated" as never }))
    ).toEqual({
      outcome: "skip",
      reason: "rule_without_legal_basis"
    });
    expect(planFor(event(), rule({ legalBasis: "whatever" as never }))).toEqual(
      {
        outcome: "skip",
        reason: "rule_without_legal_basis"
      }
    );
  });

  test("an attribution field longer than the HTTP path's ceiling is dropped", () => {
    const long = buildSubmissionReceivedPayload({
      ...facts,
      attribution: {
        ...facts.attribution,
        landingPath: `/${"a".repeat(200)}`,
        referrerHost: `${"a".repeat(250)}.test`,
        utmCampaign: "c".repeat(101)
      }
    });
    const result = planFor(event(long), rule());

    expect(result.outcome === "create" && result.touch).toMatchObject({
      landingPath: null,
      referrerHost: null,
      utmCampaign: null,
      utmSource: "newsletter"
    });

    const edge = buildSubmissionReceivedPayload({
      ...facts,
      attribution: { ...facts.attribution, landingPath: `/${"a".repeat(199)}` }
    });

    expect(
      planFor(event(edge), rule()).outcome === "create" &&
        (planFor(event(edge), rule()) as any).touch.landingPath
    ).toBe(`/${"a".repeat(199)}`);
  });

  test("occurredAt must be a strict ISO instant, not before 1900 and not beyond the skew ahead", () => {
    const base = buildSubmissionReceivedPayload(facts);
    const refused = [
      "2026-12-01",
      "2026-12-01 03:00:00",
      "Dec 1 2026",
      "2026-12-01T03:00:00+07:00",
      "1899-12-31T23:59:59.000Z",
      "2026-12-01T03:15:01.000Z"
    ];

    for (const occurredAt of refused) {
      expect(
        planFor(event({ ...base, occurredAt }), rule()),
        occurredAt
      ).toEqual({
        outcome: "refuse",
        reason: "malformed"
      });
    }

    for (const occurredAt of [
      "2026-12-01T03:15:00.000Z",
      "1900-01-01T00:00:00.000Z",
      "2026-12-01T03:00:00Z"
    ]) {
      expect(
        planFor(event({ ...base, occurredAt }), rule()).outcome,
        occurredAt
      ).toBe("create");
    }
  });
});

describe("planWebsiteFormLead: refusals are total and fail closed", () => {
  test("another event type is ignored, another producer's event of this type is forged", () => {
    expect(
      planFor(event(undefined, { eventType: "awcms.other.x" }), rule())
    ).toEqual({ outcome: "refuse", reason: "ignored" });
    expect(
      planFor(event(undefined, { producerModule: "omnichannel_inbox" }), rule())
    ).toEqual({ outcome: "refuse", reason: "forged" });
  });

  test("an unknown event version, contract version or null payload is malformed", () => {
    expect(planFor(event(undefined, { eventVersion: "2.0" }), rule())).toEqual({
      outcome: "refuse",
      reason: "malformed"
    });
    expect(
      planFor(
        event({
          ...buildSubmissionReceivedPayload(facts),
          contractVersion: "2"
        }),
        rule()
      )
    ).toEqual({ outcome: "refuse", reason: "malformed" });
    expect(planFor(event(undefined, { payload: null }), rule())).toEqual({
      outcome: "refuse",
      reason: "malformed"
    });
  });

  test("a submission the website did not authenticate and verify is malformed", () => {
    const base = buildSubmissionReceivedPayload(facts);

    for (const provenance of [
      { ...(base.provenance as object), sourceAuthenticated: false },
      { ...(base.provenance as object), originVerified: false },
      { ...(base.provenance as object), originVerified: "true" },
      null
    ]) {
      expect(planFor(event({ ...base, provenance }), rule())).toEqual({
        outcome: "refuse",
        reason: "malformed"
      });
    }
  });

  test("a bad id, kind or instant is malformed, and it is judged BEFORE the rule", () => {
    const base = buildSubmissionReceivedPayload(facts);

    for (const patch of [
      { submissionId: "not-a-uuid" },
      { sourceId: 7 },
      { kind: "newsletter" },
      { occurredAt: "yesterday" },
      { occurredAt: "2".repeat(100) }
    ]) {
      expect(planFor(event({ ...base, ...patch }), rule())).toEqual({
        outcome: "refuse",
        reason: "malformed"
      });
      expect(planFor(event({ ...base, ...patch }), null)).toEqual({
        outcome: "refuse",
        reason: "malformed"
      });
    }
  });

  test("it never throws on a hostile payload", () => {
    for (const payload of [
      {},
      { provenance: 1 },
      { attribution: "x", provenance: {} },
      Object.create(null),
      [] as never
    ]) {
      expect(() => planFor(event(payload as never), rule())).not.toThrow();
    }
  });
});

describe("the consumer refuses before it touches the database", () => {
  const forgedEvent = {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    eventType: PRODUCER_EVENT_TYPE,
    eventVersion: "1.0",
    aggregateType: "website_engagement.submission",
    aggregateId: SUBMISSION,
    orderKey: "k",
    correlationId: null,
    causationId: null,
    producerModule: "omnichannel_inbox",
    eventSequence: "1",
    payload: buildSubmissionReceivedPayload(facts),
    occurredAt: new Date(),
    recordedAt: new Date()
  };
  const noDatabase = new Proxy(
    {},
    {
      get() {
        throw new Error("the database must not be reached");
      }
    }
  ) as never;

  test("the deployment switch off, a forged and a malformed event never reach the database", async () => {
    const saved = process.env.CRM_LEADS_ENABLED;

    try {
      delete process.env.CRM_LEADS_ENABLED;
      expect(
        await handleWebsiteSubmissionReceived(noDatabase, TENANT, {
          ...forgedEvent,
          producerModule: "website_engagement"
        })
      ).toEqual({ handled: false, reason: "inactive" });

      process.env.CRM_LEADS_ENABLED = "true";
      expect(
        await handleWebsiteSubmissionReceived(noDatabase, TENANT, forgedEvent)
      ).toEqual({ handled: false, reason: "forged" });
      expect(
        await handleWebsiteSubmissionReceived(noDatabase, TENANT, {
          ...forgedEvent,
          producerModule: "website_engagement",
          payload: { contractVersion: "2" }
        })
      ).toEqual({ handled: false, reason: "malformed" });
      expect(
        await handleWebsiteSubmissionReceived(noDatabase, TENANT, {
          ...forgedEvent,
          eventType: "awcms.other.event"
        })
      ).toEqual({ handled: false, reason: "ignored" });
    } finally {
      if (saved === undefined) delete process.env.CRM_LEADS_ENABLED;
      else process.env.CRM_LEADS_ENABLED = saved;
    }
  });
});
