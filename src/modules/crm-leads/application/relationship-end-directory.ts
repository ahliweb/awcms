/**
 * The end of the customer relationship behind a converted lead (Issue #2338,
 * ADR-0189 amendment of 26 December 2026).
 *
 * This module does not know when a customer stops being one: the module that
 * owns the relationship reports it through the `crm_lead` port, and only that
 * report starts the retention period of the lead's name and contact points
 * (`sql/1008`). There is no fallback to the conversion date.
 *
 * One write, decided under the lead's row lock, with the replay and order rules
 * of the consent reference. It does not bump
 * the lead's `version`: staff do not edit it, so it must not make a person's
 * open edit a `version_conflict`. When the report was STORED is stamped by a
 * trigger, and nothing is erased for 30 days after that.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import type {
  CrmLeadRelationshipEndOutcome,
  CrmLeadRelationshipEndRequest
} from "../../_shared/ports/crm-lead-port";
import {
  CRM_LEADS_MODULE_KEY,
  isCrmLeadsEnabled
} from "../domain/crm-leads-constants";
import { parseRelationshipEndRequest } from "../domain/relationship-end";
import { lockLead } from "./lead-directory";
import { fetchSettings } from "./settings-directory";

type Sql = Bun.SQL;

export async function recordRelationshipEnd(
  tx: Sql,
  tenantId: string,
  actorTenantUserId: string | null,
  request: CrmLeadRelationshipEndRequest,
  correlationId: string | null = null
): Promise<CrmLeadRelationshipEndOutcome> {
  const input = parseRelationshipEndRequest(request);

  if (!input) return { outcome: "input_invalid" };

  // The port is not a back door around the switches (ADR-0153 section 1). One
  // exception, by the owner's decision (ADR-0189, amendment of #2338): "active
  // again" is stored with the module off, because the retention sweep runs then
  // too and this report can only stop an erasure.
  if (
    input.endedAt !== null &&
    (!isCrmLeadsEnabled() || !(await fetchSettings(tx, tenantId)).enabled)
  ) {
    return { outcome: "module_disabled" };
  }

  const found = (await tx`
    SELECT lead_id FROM awcms_crm_lead_conversions
    WHERE tenant_id = ${tenantId} AND id = ${input.conversionId}
  `) as { lead_id: string }[];

  if (!found[0]) return { outcome: "not_found" };

  const leadId = found[0].lead_id;
  const lead = await lockLead(tx, tenantId, leadId);

  if (!lead) return { outcome: "not_found" };

  // A soft-deleted lead is accepted: its name is still stored.
  if (lead.status === "anonymized") return { outcome: "not_open" };

  // Read AFTER the lock: a reversal locks the lead first too.
  const stored = (
    (await tx`
      SELECT c.reversed_at, l.relationship_ended_at,
             l.relationship_end_change_ref, l.relationship_end_occurred_at
      FROM awcms_crm_lead_conversions c
      JOIN awcms_crm_leads l ON l.tenant_id = c.tenant_id AND l.id = c.lead_id
      WHERE c.tenant_id = ${tenantId} AND c.id = ${input.conversionId}
    `) as {
      reversed_at: Date | null;
      relationship_ended_at: Date | null;
      relationship_end_change_ref: string | null;
      relationship_end_occurred_at: Date | null;
    }[]
  )[0]!;

  if (stored.reversed_at) return { outcome: "conversion_reversed" };

  const previous = stored.relationship_ended_at;
  const sameEnd =
    (previous?.getTime() ?? null) === (input.endedAt?.getTime() ?? null);

  if (stored.relationship_end_occurred_at) {
    const order =
      input.occurredAt.getTime() -
      stored.relationship_end_occurred_at.getTime();

    if (stored.relationship_end_change_ref === input.changeRef) {
      return {
        outcome: sameEnd && order === 0 ? "replayed" : "change_ref_reused"
      };
    }

    if (order <= 0) return { outcome: "stale" };
  }

  await tx`
    UPDATE awcms_crm_leads
    SET relationship_ended_at = ${input.endedAt},
        relationship_end_change_ref = ${input.changeRef},
        relationship_end_occurred_at = ${input.occurredAt}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;

  // The replay key and the order moved; the end itself did not.
  if (sameEnd) return { outcome: "unchanged", leadId };

  // Ids and dates only: never a name or a contact value.
  await recordAuditEvent(tx, {
    tenantId,
    ...(actorTenantUserId ? { actorTenantUserId } : {}),
    moduleKey: CRM_LEADS_MODULE_KEY,
    action: "crm_leads.relationship_end.change",
    resourceType: "crm_leads_lead",
    resourceId: leadId,
    severity: "warning",
    message: input.endedAt
      ? "The end of a customer relationship was reported."
      : "A customer relationship was reported active again.",
    attributes: {
      leadId,
      conversionId: input.conversionId,
      changeRef: input.changeRef,
      endedAt: input.endedAt?.toISOString() ?? null,
      previousEndedAt: previous?.toISOString() ?? null
    },
    ...(correlationId ? { correlationId } : {})
  });

  return { outcome: "recorded", leadId };
}
