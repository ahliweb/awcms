/**
 * The `crm_leads.website_form_intake` consumer (Issue #1674, ADR-0153 section 4,
 * ADR-0155, ADR-0134; owner decision of 9 December 2026, option A).
 *
 * `website_engagement` EMITS `awcms.website_engagement.submission.received`; this
 * module consumes it. The dispatcher runs as `awcms_worker`, which holds no
 * privilege on any `crm_leads` table, so the lead is made by ONE database
 * function (`awcms_crm_lead_website_intake`, sql/720) that decides the rule,
 * the pipeline and the legal basis itself. This file does only what the function
 * cannot: validate the event (`parseWebsiteSubmission`), call the function, and
 * write the `lead.created` event and the audit row in the same transaction.
 *
 * Failure policy. An event that is not usable (`ignored`, `forged`,
 * `malformed`) is logged at warning with its tenant and event id and is not
 * retried: a retry cannot repair it. A skip (no rule, a disabled rule, a kind
 * the rule does not name, the tenant switch off, a withdrawn or unknown
 * submission) is the DESIGNED answer and writes nothing. So is a rule that states
 * `consent` for a submission that only saw a notice (Issue #2379); that one is also
 * logged and audited at warning, because it is final and only a person can settle
 * it. A database failure is thrown, so the delivery is retried and then
 * dead-lettered, never swallowed.
 *
 * No identifier is read or written: the event carries none and the lead is born
 * without a name or a contact point (staff reveal the submission through
 * `website_engagement`'s audited reveal and add them by hand).
 */
import { log } from "../../../lib/logging/logger";
import type { DomainEventForHandler } from "../../_shared/domain-event-consumer-contract";
import { resolveModuleAvailability } from "../../identity-access/application/auth-context";
import { requiredEntitlementForModule } from "../../identity-access/domain/entitlement";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  CRM_LEADS_MODULE_KEY,
  isCrmLeadsEnabled,
  type StageCategory
} from "../domain/crm-leads-constants";
import { buildLeadCreatedPayload } from "../domain/crm-leads-events";
import { CRM_LEAD_CREATED_EVENT_TYPE } from "../domain/crm-leads-constants";
import { parseWebsiteSubmission } from "../domain/website-form-intake";
import { emitLeadEvent } from "./lead-events";

type Sql = Bun.SQL;

export type WebsiteIntakeResult =
  | {
      handled: false;
      reason: "inactive" | "ignored" | "forged" | "malformed";
    }
  | {
      handled: true;
      outcome:
        | "created"
        | "duplicate"
        | "kind_not_ruled"
        | "submission_not_found"
        | "before_activation"
        | "notice_is_not_consent"
        | "tenant_disabled"
        | "no_rule"
        | "pipeline_unavailable";
      leadId: string | null;
    };

type FunctionRow = {
  o_outcome: string;
  o_lead_id: string | null;
  o_touch_id: string | null;
  o_pipeline_id: string | null;
  o_revision_id: string | null;
  o_stage_key: string | null;
  o_stage_category: StageCategory | null;
  o_legal_basis: string | null;
  o_occurred_at: Date | null;
};

export async function handleWebsiteSubmissionReceived(
  tx: Sql,
  tenantId: string,
  event: DomainEventForHandler,
  now: Date = new Date()
): Promise<WebsiteIntakeResult> {
  if (!isCrmLeadsEnabled()) return { handled: false, reason: "inactive" };

  const parsed = parseWebsiteSubmission(event, now);

  if (parsed.outcome === "refuse") {
    if (parsed.reason !== "ignored") {
      log("warning", "crm_leads.website_intake_refused", {
        tenantId,
        moduleKey: CRM_LEADS_MODULE_KEY,
        eventId: event.id,
        reason: parsed.reason
      });
    }

    return { handled: false, reason: parsed.reason };
  }

  // Module Management, per tenant (the chokepoint's own question for a request).
  const { listModules } = await import("../../index");
  const availability = await resolveModuleAvailability(
    tx,
    tenantId,
    CRM_LEADS_MODULE_KEY,
    requiredEntitlementForModule(CRM_LEADS_MODULE_KEY, listModules()),
    now
  );

  if (!availability.enabled || !availability.entitlementHeld) {
    return { handled: false, reason: "inactive" };
  }

  const s = parsed.submission;
  // Only the ids go to the function: it reads the attribution and the instant
  // from the submission row itself (sql/720), so nothing the caller says about the
  // submission is stored.
  const rows = (await tx`
    SELECT * FROM awcms_crm_lead_website_intake(
      ${tenantId}::uuid, ${s.sourceId}::uuid, ${s.submissionId}::uuid,
      ${s.kind}::text
    )
  `) as FunctionRow[];
  const row = rows[0]!;

  if (row.o_outcome === "notice_is_not_consent") {
    // The rule and the website disagree, and only a person can settle it.
    log("warning", "crm_leads.website_intake_notice_is_not_consent", {
      tenantId,
      moduleKey: CRM_LEADS_MODULE_KEY,
      eventId: event.id,
      sourceId: s.sourceId
    });
    await recordAuditEvent(tx, {
      tenantId,
      moduleKey: CRM_LEADS_MODULE_KEY,
      action: "crm_leads.website_intake.notice_is_not_consent",
      resourceType: "crm_leads_intake_rule",
      severity: "warning",
      message:
        "No lead: the intake rule states consent and the website showed a notice.",
      attributes: {
        sourceKind: "website_form",
        sourceRef: s.sourceId,
        submissionId: s.submissionId,
        kind: s.kind,
        sourceEventId: event.id
      },
      ...(event.correlationId ? { correlationId: event.correlationId } : {})
    });
  }

  if (row.o_outcome !== "created") {
    return {
      handled: true,
      outcome: row.o_outcome as Exclude<
        Extract<WebsiteIntakeResult, { handled: true }>["outcome"],
        "created"
      >,
      leadId: row.o_lead_id
    };
  }

  const leadId = row.o_lead_id!;

  await emitLeadEvent(
    tx,
    tenantId,
    {
      correlationId: event.correlationId,
      actorTenantUserId: null,
      idempotencyKey: null
    },
    {
      eventType: CRM_LEAD_CREATED_EVENT_TYPE,
      aggregateId: leadId,
      payload: buildLeadCreatedPayload({
        leadId,
        pipelineId: row.o_pipeline_id!,
        revisionId: row.o_revision_id!,
        stageKey: row.o_stage_key!,
        stageCategory: row.o_stage_category!,
        touchId: row.o_touch_id!,
        sourceKind: "website_form",
        channelAccountId: s.sourceId,
        campaignRef: null,
        submissionId: s.submissionId,
        contactPointKinds: [],
        ownerTenantUserId: null,
        occurredAt: new Date(row.o_occurred_at!),
        recordedAt: now
      })
    }
  );

  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: CRM_LEADS_MODULE_KEY,
    action: "crm_leads.lead.create",
    resourceType: "crm_leads_lead",
    resourceId: leadId,
    severity: "info",
    message: "Lead created from a website submission.",
    attributes: {
      pipelineId: row.o_pipeline_id,
      stageKey: row.o_stage_key,
      sourceKind: "website_form",
      contactPointCount: 0,
      intake: "website_form",
      sourceEventId: event.id
    },
    ...(event.correlationId ? { correlationId: event.correlationId } : {})
  });

  return { handled: true, outcome: "created", leadId };
}
