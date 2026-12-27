/**
 * The decision core of the `website_form` intake (Issue #1674, ADR-0153 section
 * 4, ADR-0155): what a `website_engagement.submission.received` event means for
 * `crm_leads`, as a PURE function of the event and the tenant's rule. No
 * database, no I/O, so every refusal below is a unit test.
 *
 * ## What it decides
 *
 *   - the event is what it says it is: the registered type and version, produced
 *     by `website_engagement` (an event another module appended under that type
 *     is `forged`, never acted on), with the shape the producer's contract
 *     promises (`malformed` otherwise: a retry cannot repair it);
 *   - it is a submission the website AUTHENTICATED and Origin-verified (the
 *     producer only ever writes `true`; anything else is `malformed`);
 *   - the tenant's RULE for that source says to create a lead: no rule, a
 *     disabled rule (the default) or a `kind` the rule does not name is a
 *     `skip`, never a lead. `interaction` can never create a lead (it carries no
 *     contact detail and no consent: there would be nobody to follow up);
 *   - the touch the lead would be born with: kind `website_form`, the website
 *     SOURCE as the channel reference, the SUBMISSION id as the event key, the
 *     legal basis the RULE states (the controller's statement, ADR-0153 section
 *     5: never the visitor's tick and never `not_stated`), and the attribution
 *     the browser reported, shape-checked and DROPPED (not refused) when it does
 *     not fit.
 *
 * ## What it never does
 *
 * It copies NO identifier: the event carries none (ADR-0155 section 6), and this
 * function ignores any key the contract does not name, so a producer that one day
 * put a name or an address into the payload would still not reach a lead. It
 * grants no consent and creates no profile (N2, N3). The submission's consent
 * block is evidence for the consent-reference work of #1676. Only its mode is read,
 * from the stored row: a rule that states `consent` makes no lead from a
 * submission that saw a notice (Issue #2379).
 *
 * ## The intake key
 *
 * `(website_form, source id, submission id)`. The submission id is the server's
 * own identifier of `(source, clientEventId)`, which ADR-0155 makes unique, so a
 * replayed submission is the same key; using it instead of the client-supplied
 * `clientEventId` keeps a value the visitor's browser chose out of the key.
 */
import {
  EARLIEST_BUSINESS_DATE,
  LEGAL_BASES,
  type LegalBasis,
  WEBSITE_ENGAGEMENT_PRODUCER_MODULE,
  WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE,
  WEBSITE_FORM_LEAD_KINDS,
  type WebsiteFormLeadKind
} from "./crm-leads-constants";
import {
  MAX_FUTURE_SKEW_MS,
  SOURCE_ATTRIBUTION_MAX_LENGTH,
  SOURCE_ATTRIBUTION_PATTERNS,
  isUuid
} from "./crm-leads-validation";

/** What the tenant states for one website source (O8: absent or disabled means no lead). */
export type WebsiteFormRule = {
  /** The tenant the rule belongs to: judged against the delivery's tenant. */
  tenantId: string;
  sourceId: string;
  pipelineId: string;
  /** The submission kinds that create a lead; never `interaction`. */
  kinds: readonly WebsiteFormLeadKind[];
  /** The controller's stated basis; `not_stated` can never be enabled. */
  legalBasis: Exclude<LegalBasis, "not_stated">;
  enabled: boolean;
};

/** The event, as `DomainEventForHandler` narrows it (only what is read here). */
export type WebsiteSubmissionEvent = {
  eventType: string;
  eventVersion: string;
  producerModule: string;
  payload: Record<string, unknown> | null;
};

export type WebsiteFormTouch = {
  kind: "website_form";
  /** The website source id: the channel reference of the touch. */
  channelAccountId: string;
  /** The submission id: the replay key of the touch. */
  externalEventId: string;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  landingPath: string | null;
  referrerHost: string | null;
  legalBasis: Exclude<LegalBasis, "not_stated">;
  occurredAt: Date;
};

export type WebsiteFormPlan =
  | {
      outcome: "create";
      pipelineId: string;
      touch: WebsiteFormTouch;
    }
  | { outcome: "skip"; reason: SkipReason }
  | { outcome: "refuse"; reason: RefuseReason };

export type SkipReason =
  | "no_rule"
  | "rule_disabled"
  | "rule_without_legal_basis"
  | "kind_not_ruled"
  | "notice_is_not_consent";
export type RefuseReason = "ignored" | "forged" | "malformed";

const SUBMISSION_KINDS = ["contact", "lead", "interaction"] as const;
/** Strict ISO-8601 UTC, as the producer writes it (`toISOString`); nothing `new Date` would merely tolerate. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const EARLIEST_INSTANT = new Date(`${EARLIEST_BUSINESS_DATE}T00:00:00Z`);

/** An ISO instant inside the same bounds the HTTP intake enforces (not before 1900, not beyond the skew ahead of `now`). */
function isoInstant(value: unknown, now: Date): Date | null {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return null;

  const parsed = new Date(value);

  return Number.isNaN(parsed.getTime()) ||
    parsed < EARLIEST_INSTANT ||
    parsed.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS
    ? null
    : parsed;
}

/** A shape- and length-checked attribution string, or `null` when it does not fit (dropped, never echoed, never refused). */
function attribution(
  raw: unknown,
  key: string,
  pattern: RegExp,
  maxLength: number
): string | null {
  if (typeof raw !== "object" || raw === null) return null;

  const value = (raw as Record<string, unknown>)[key];

  return typeof value === "string" &&
    value.length <= maxLength &&
    pattern.test(value)
    ? value
    : null;
}

/** What an accepted event states about the submission (rule-independent). */
export type ParsedWebsiteSubmission = {
  kind: "contact" | "lead" | "interaction";
  sourceId: string;
  submissionId: string;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  landingPath: string | null;
  referrerHost: string | null;
  occurredAt: Date;
};

/**
 * The event half of the decision, with no rule: the registered type, version
 * and producer, the contract's shape, the website's own authentication and the
 * bounds of the facts. The consumer runs THIS before it asks the database, whose
 * function then decides the rule (the worker cannot read the rule table).
 */
export function parseWebsiteSubmission(
  event: WebsiteSubmissionEvent,
  now: Date = new Date()
):
  | { outcome: "parsed"; submission: ParsedWebsiteSubmission }
  | { outcome: "refuse"; reason: RefuseReason } {
  if (event.eventType !== WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE) {
    return { outcome: "refuse", reason: "ignored" };
  }

  if (event.producerModule !== WEBSITE_ENGAGEMENT_PRODUCER_MODULE) {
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

  const provenance = payload.provenance as Record<string, unknown> | undefined;
  const occurredAt = isoInstant(payload.occurredAt, now);

  if (
    payload.contractVersion !== "1" ||
    !isUuid(payload.submissionId) ||
    !isUuid(payload.sourceId) ||
    typeof payload.kind !== "string" ||
    !(SUBMISSION_KINDS as readonly string[]).includes(payload.kind) ||
    occurredAt === null ||
    typeof provenance !== "object" ||
    provenance === null ||
    provenance.sourceAuthenticated !== true ||
    provenance.originVerified !== true
  ) {
    return { outcome: "refuse", reason: "malformed" };
  }

  const reported = payload.attribution;

  return {
    outcome: "parsed",
    submission: {
      kind: payload.kind as ParsedWebsiteSubmission["kind"],
      sourceId: payload.sourceId.toLowerCase(),
      submissionId: payload.submissionId.toLowerCase(),
      utmSource: attribution(
        reported,
        "utmSource",
        SOURCE_ATTRIBUTION_PATTERNS.utm,
        SOURCE_ATTRIBUTION_MAX_LENGTH.utm
      ),
      utmMedium: attribution(
        reported,
        "utmMedium",
        SOURCE_ATTRIBUTION_PATTERNS.utm,
        SOURCE_ATTRIBUTION_MAX_LENGTH.utm
      ),
      utmCampaign: attribution(
        reported,
        "utmCampaign",
        SOURCE_ATTRIBUTION_PATTERNS.utm,
        SOURCE_ATTRIBUTION_MAX_LENGTH.utm
      ),
      landingPath: attribution(
        reported,
        "landingPath",
        SOURCE_ATTRIBUTION_PATTERNS.landingPath,
        SOURCE_ATTRIBUTION_MAX_LENGTH.landingPath
      ),
      referrerHost: attribution(
        reported,
        "referrerHost",
        SOURCE_ATTRIBUTION_PATTERNS.referrerHost,
        SOURCE_ATTRIBUTION_MAX_LENGTH.referrerHost
      ),
      occurredAt: occurredAt as Date
    }
  };
}

/**
 * The reference rule semantics (the plan for one event under the tenant's rule
 * for its source; `null` when the tenant has none). The DATABASE function
 * `awcms_crm_lead_website_intake` (sql/720) is the authority at runtime; this is
 * its pure twin, and `crm-leads-website-form-intake.integration.test.ts` pins that
 * the two agree on every rule state. Total: never throws on any payload.
 */
export function planWebsiteFormLead(
  event: WebsiteSubmissionEvent,
  rule: WebsiteFormRule | null,
  context: {
    tenantId: string;
    now?: Date;
    /** The `consent_mode` of the stored submission; the payload is not trusted for it. */
    consentMode?: string | null;
  }
): WebsiteFormPlan {
  const parsed = parseWebsiteSubmission(event, context.now ?? new Date());

  if (parsed.outcome === "refuse") return parsed;

  const { kind, sourceId, submissionId, occurredAt } = parsed.submission;
  const payload = { kind };
  // The rule must be the rule OF THIS SOURCE: a caller that hands the planner
  // another source's rule gets no lead, not a lead in that rule's pipeline.
  if (
    rule === null ||
    rule.sourceId.toLowerCase() !== sourceId ||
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

  if (
    !(WEBSITE_FORM_LEAD_KINDS as readonly string[]).includes(payload.kind) ||
    !rule.kinds.includes(payload.kind as WebsiteFormLeadKind)
  ) {
    return { outcome: "skip", reason: "kind_not_ruled" };
  }

  // Issue #2379: the website asked for nothing, so the rule may not call it a
  // consent.
  if (rule.legalBasis === "consent" && context.consentMode === "notice") {
    return { outcome: "skip", reason: "notice_is_not_consent" };
  }

  return {
    outcome: "create",
    pipelineId: rule.pipelineId,
    touch: {
      kind: "website_form",
      channelAccountId: sourceId,
      externalEventId: submissionId,
      utmSource: parsed.submission.utmSource,
      utmMedium: parsed.submission.utmMedium,
      utmCampaign: parsed.submission.utmCampaign,
      landingPath: parsed.submission.landingPath,
      referrerHost: parsed.submission.referrerHost,
      legalBasis: rule.legalBasis,
      occurredAt
    }
  };
}
