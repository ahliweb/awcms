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
import {
  planWebsiteFormLead,
  type WebsiteFormRule,
  type WebsiteSubmissionEvent
} from "../src/modules/crm-leads/domain/website-form-intake";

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

const rule = (patch: Partial<WebsiteFormRule> = {}): WebsiteFormRule => ({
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
    const plan = planWebsiteFormLead(event(), rule());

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
    expect(planWebsiteFormLead(event(), null)).toEqual({
      outcome: "skip",
      reason: "no_rule"
    });
    expect(planWebsiteFormLead(event(), rule({ enabled: false }))).toEqual({
      outcome: "skip",
      reason: "rule_disabled"
    });
    expect(
      planWebsiteFormLead(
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

    expect(planWebsiteFormLead(event(contact), rule()).outcome).toBe("skip");
    expect(
      planWebsiteFormLead(event(contact), rule({ kinds: ["lead", "contact"] }))
        .outcome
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
      planWebsiteFormLead(
        event(interaction),
        rule({ kinds: ["lead", "contact", "interaction"] as never })
      )
    ).toEqual({ outcome: "skip", reason: "kind_not_ruled" });
  });
});

describe("planWebsiteFormLead: the key, the basis and what is never copied", () => {
  test("the key is (source, submission): the client's event id is not in it", () => {
    const a = planWebsiteFormLead(event(), rule());
    const b = planWebsiteFormLead(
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
    const plan = planWebsiteFormLead(event(upper), rule());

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
    const plan = planWebsiteFormLead(
      event(marketing),
      rule({ legalBasis: "contract_steps" })
    );

    expect(plan.outcome === "create" && plan.touch.legalBasis).toBe(
      "contract_steps"
    );
  });

  test("an identifier smuggled into the payload never reaches the plan", () => {
    const polluted = {
      ...buildSubmissionReceivedPayload(facts),
      name: "Ada Lovelace",
      email: "ada.private@example.test",
      phone: "+628123456789",
      message: "call me"
    };
    const text = JSON.stringify(planWebsiteFormLead(event(polluted), rule()));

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
    const plan = planWebsiteFormLead(event(hostile), rule());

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

    const plan = planWebsiteFormLead(event(payload), rule());

    expect(plan.outcome).toBe("create");
    expect(plan.outcome === "create" && plan.touch.landingPath).toBeNull();
  });
});

describe("planWebsiteFormLead: refusals are total and fail closed", () => {
  test("another event type is ignored, another producer's event of this type is forged", () => {
    expect(
      planWebsiteFormLead(
        event(undefined, { eventType: "awcms.other.x" }),
        rule()
      )
    ).toEqual({ outcome: "refuse", reason: "ignored" });
    expect(
      planWebsiteFormLead(
        event(undefined, { producerModule: "omnichannel_inbox" }),
        rule()
      )
    ).toEqual({ outcome: "refuse", reason: "forged" });
  });

  test("an unknown event version, contract version or null payload is malformed", () => {
    expect(
      planWebsiteFormLead(event(undefined, { eventVersion: "2.0" }), rule())
    ).toEqual({ outcome: "refuse", reason: "malformed" });
    expect(
      planWebsiteFormLead(
        event({
          ...buildSubmissionReceivedPayload(facts),
          contractVersion: "2"
        }),
        rule()
      )
    ).toEqual({ outcome: "refuse", reason: "malformed" });
    expect(
      planWebsiteFormLead(event(undefined, { payload: null }), rule())
    ).toEqual({ outcome: "refuse", reason: "malformed" });
  });

  test("a submission the website did not authenticate and verify is malformed", () => {
    const base = buildSubmissionReceivedPayload(facts);

    for (const provenance of [
      { ...(base.provenance as object), sourceAuthenticated: false },
      { ...(base.provenance as object), originVerified: false },
      { ...(base.provenance as object), originVerified: "true" },
      null
    ]) {
      expect(
        planWebsiteFormLead(event({ ...base, provenance }), rule())
      ).toEqual({ outcome: "refuse", reason: "malformed" });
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
      expect(planWebsiteFormLead(event({ ...base, ...patch }), rule())).toEqual(
        { outcome: "refuse", reason: "malformed" }
      );
      expect(planWebsiteFormLead(event({ ...base, ...patch }), null)).toEqual({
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
      expect(() =>
        planWebsiteFormLead(event(payload as never), rule())
      ).not.toThrow();
    }
  });
});
