/**
 * The `crm_leads.inbound_message_intake` consumer (Issue #1674, ADR-0153 section
 * 4, ADR-0134; owner decisions of 9 and 16 December 2026).
 *
 * `telegram_engagement` EMITS `awcms.telegram_engagement.interaction.received`;
 * this module consumes it. The dispatcher runs as `awcms_worker`, which holds no
 * privilege on any `crm_leads` table, so the lead is made by ONE database
 * function (`awcms_crm_lead_inbound_intake`, sql/945) that decides the message,
 * the contact, the rule, the pipeline and the legal basis itself. This file does
 * only what the function cannot: validate the event
 * (`parseTelegramInteraction`), call the function, and write the `lead.created`
 * event and the audit row in the same transaction.
 *
 * One lead per contact, from the first QUALIFYING `message` after the rule was
 * enabled. A `/start` (`command`) and a `membership` update are a designed skip
 * and never reach the database.
 *
 * Failure policy. An event that is not usable (`ignored`, `forged`,
 * `malformed`) is logged at warning with its tenant and event id and is not
 * retried: a retry cannot repair it. A skip (no rule, a disabled rule, the tenant
 * switch off, a message nothing backs, a contact that is stopped, blocked or
 * erased, a contact with any opt-out in the consent ledger, a message received
 * before the rule was enabled) is the DESIGNED answer
 * and writes nothing; it is final, the event is delivered and not replayed. A
 * database failure is thrown, so the delivery is retried and then dead-lettered,
 * never swallowed.
 *
 * No identifier is read or written: the event carries none, and the lead is born
 * without a name, a contact point or a link to the Telegram contact (staff link
 * it through `contact_link_evidence`).
 */
import { log } from "../../../lib/logging/logger";
import type { DomainEventForHandler } from "../../_shared/domain-event-consumer-contract";
import { resolveModuleAvailability } from "../../identity-access/application/auth-context";
import { requiredEntitlementForModule } from "../../identity-access/domain/entitlement";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  CRM_LEADS_MODULE_KEY,
  CRM_LEAD_CREATED_EVENT_TYPE,
  isCrmLeadsEnabled,
  type StageCategory
} from "../domain/crm-leads-constants";
import { buildLeadCreatedPayload } from "../domain/crm-leads-events";
import { parseTelegramInteraction } from "../domain/inbound-message-intake";
import { emitLeadEvent } from "./lead-events";

type Sql = Bun.SQL;

export type InboundIntakeResult =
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
        | "message_not_found"
        | "contact_unavailable"
        | "opted_out"
        | "before_activation"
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

export async function handleTelegramInteractionReceived(
  tx: Sql,
  tenantId: string,
  event: DomainEventForHandler,
  now: Date = new Date()
): Promise<InboundIntakeResult> {
  if (!isCrmLeadsEnabled()) return { handled: false, reason: "inactive" };

  const parsed = parseTelegramInteraction(event, now);

  if (parsed.outcome === "refuse") {
    if (parsed.reason !== "ignored") {
      log("warning", "crm_leads.inbound_intake_refused", {
        tenantId,
        moduleKey: CRM_LEADS_MODULE_KEY,
        eventId: event.id,
        reason: parsed.reason
      });
    }

    return { handled: false, reason: parsed.reason };
  }

  const interaction = parsed.interaction;

  // Only a message creates a lead: a `/start` or a membership update is a
  // designed skip, decided before anything is read.
  if (interaction.eventKind !== "message") {
    return { handled: true, outcome: "kind_not_ruled", leadId: null };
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

  // Only ids go to the function: it reads the instant from the message receipt
  // itself (sql/945), so nothing the caller says about the message is stored.
  const rows = (await tx`
    SELECT * FROM awcms_crm_lead_inbound_intake(
      ${tenantId}::uuid, ${interaction.accountId}::uuid,
      ${interaction.contactRef}::uuid, ${interaction.updateId}::bigint
    )
  `) as FunctionRow[];
  const row = rows[0]!;

  if (row.o_outcome !== "created") {
    return {
      handled: true,
      outcome: row.o_outcome as Exclude<
        Extract<InboundIntakeResult, { handled: true }>["outcome"],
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
        sourceKind: "inbound_message",
        channelAccountId: interaction.accountId,
        campaignRef: null,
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
    message: "Lead created from an inbound message.",
    attributes: {
      pipelineId: row.o_pipeline_id,
      stageKey: row.o_stage_key,
      sourceKind: "inbound_message",
      contactPointCount: 0,
      intake: "inbound_message",
      sourceEventId: event.id
    },
    ...(event.correlationId ? { correlationId: event.correlationId } : {})
  });

  return { handled: true, outcome: "created", leadId };
}
