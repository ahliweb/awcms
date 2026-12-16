/**
 * The OPAQUE consent reference of a lead (Issue #1676, ADR-0153 N3, owner
 * decision of 6 December 2026).
 *
 * The consent authority writes a reference through the `lead_consent_reference`
 * port; this module stores it on the lead row (`sql/951`) and publishes
 * `lead.consent_changed`. It stores NO consent status, derives none and decides
 * nothing from the reference. See the port file for the whole contract.
 *
 * ## One write, decided under the lead's row lock
 *
 * The lead is locked in the module's lock order (pipeline shared, then lead
 * `FOR UPDATE`), so two changes of one lead serialise: the second sees the
 * first one's replay key and watermark. The write does NOT bump the lead's
 * `version` or its `updated_*` stamps: the reference is not something staff
 * edit, so it must not make an operator's open edit a `version_conflict`.
 *
 * ## Replay, order, and what is written
 *
 * - the same `changeRef` as the stored one: `replayed` (or `change_ref_reused`
 *   when its content differs), nothing written;
 * - an `occurredAt` that is not strictly later than the stored one: `stale`,
 *   nothing written, so a late older change never overwrites a newer one;
 * - the same reference from the same authority: `unchanged`, only the replay
 *   key and watermark advance (so a later, older different change stays
 *   `stale`), no event, no audit;
 * - otherwise `recorded`: the columns, one `lead.consent_changed` event and one
 *   warning audit row (ids only), in the caller's transaction.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import type {
  LeadConsentReference,
  LeadConsentReferenceOutcome,
  LeadConsentReferenceRequest
} from "../../_shared/ports/lead-consent-reference-port";
import {
  CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE,
  CRM_LEADS_MODULE_KEY,
  isCrmLeadsEnabled
} from "../domain/crm-leads-constants";
import { buildLeadConsentChangedPayload } from "../domain/crm-leads-events";
import { validateConsentReferenceRequest } from "../domain/consent-reference";
import { isUuid } from "../domain/crm-leads-validation";
import { lockLead } from "./lead-directory";
import { emitLeadEvent } from "./lead-events";
import { fetchSettings } from "./settings-directory";

type Sql = Bun.SQL;

type ConsentColumns = {
  consent_ref: string | null;
  consent_ref_authority: string | null;
  consent_ref_change_ref: string | null;
  consent_ref_occurred_at: Date | null;
  consent_ref_recorded_at: Date | null;
};

function toReference(row: ConsentColumns): LeadConsentReference | null {
  if (
    row.consent_ref_authority === null ||
    row.consent_ref_change_ref === null ||
    row.consent_ref_occurred_at === null ||
    row.consent_ref_recorded_at === null
  ) {
    return null;
  }

  return {
    reference: row.consent_ref,
    authorityKey: row.consent_ref_authority,
    changeRef: row.consent_ref_change_ref,
    occurredAt: row.consent_ref_occurred_at,
    recordedAt: row.consent_ref_recorded_at
  };
}

export async function readLeadConsentReference(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadConsentReference | null> {
  if (!isUuid(leadId)) return null;

  const rows = (await tx`
    SELECT consent_ref, consent_ref_authority, consent_ref_change_ref,
           consent_ref_occurred_at, consent_ref_recorded_at
    FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId} AND id = ${leadId.toLowerCase()}
      AND status <> 'anonymized'
  `) as ConsentColumns[];

  return rows[0] ? toReference(rows[0]) : null;
}

export async function recordLeadConsentReference(
  tx: Sql,
  tenantId: string,
  actorTenantUserId: string | null,
  request: LeadConsentReferenceRequest,
  correlationId: string | null = null
): Promise<LeadConsentReferenceOutcome> {
  const validated = validateConsentReferenceRequest(request);

  if (!validated.valid) return { outcome: "input_invalid" };

  const input = validated.value;

  // The module is off at three levels (ADR-0153 section 1); the port is not a
  // back door around any of them. The deployment switch first (no query), then
  // the tenant's own.
  if (!isCrmLeadsEnabled()) return { outcome: "module_disabled" };

  if (!(await fetchSettings(tx, tenantId)).enabled) {
    return { outcome: "module_disabled" };
  }

  const lead = await lockLead(tx, tenantId, input.leadId);

  // One answer for a lead that does not exist, is another tenant's (RLS hides
  // it) and one that was anonymised (it carries no reference, by constraint).
  if (!lead || lead.status === "anonymized") return { outcome: "not_found" };

  const stored = (
    (await tx`
      SELECT consent_ref, consent_ref_authority, consent_ref_change_ref,
             consent_ref_occurred_at, consent_ref_recorded_at
      FROM awcms_crm_leads
      WHERE tenant_id = ${tenantId} AND id = ${input.leadId}
    `) as ConsentColumns[]
  )[0]!;
  const current = toReference(stored);

  if (current) {
    if (current.changeRef === input.changeRef) {
      return current.authorityKey === input.authorityKey &&
        current.reference === input.reference &&
        current.occurredAt.getTime() === input.occurredAt.getTime()
        ? { outcome: "replayed" }
        : { outcome: "change_ref_reused" };
    }

    if (input.occurredAt.getTime() <= current.occurredAt.getTime()) {
      return { outcome: "stale" };
    }
  }

  const changed =
    current === null ||
    current.reference !== input.reference ||
    current.authorityKey !== input.authorityKey;

  // A first write that CLEARS nothing is still a first write: it records who
  // spoke and when, so a later older change is stale. It is not a change, so
  // it publishes nothing.
  const publishes = current === null ? input.reference !== null : changed;

  const written = (await tx`
    UPDATE awcms_crm_leads
    SET consent_ref = ${input.reference},
        consent_ref_authority = ${input.authorityKey},
        consent_ref_change_ref = ${input.changeRef},
        consent_ref_occurred_at = ${input.occurredAt},
        consent_ref_recorded_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${input.leadId}
    RETURNING consent_ref_recorded_at
  `) as { consent_ref_recorded_at: Date }[];
  const recordedAt = written[0]!.consent_ref_recorded_at;

  if (!publishes) return { outcome: "unchanged" };

  await emitLeadEvent(
    tx,
    tenantId,
    { correlationId, actorTenantUserId },
    {
      eventType: CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE,
      aggregateId: input.leadId,
      payload: buildLeadConsentChangedPayload({
        leadId: input.leadId,
        reference: input.reference,
        authorityKey: input.authorityKey,
        changeRef: input.changeRef,
        occurredAt: input.occurredAt,
        recordedAt
      }),
      occurredAt: input.occurredAt
    }
  );

  // Ids and fixed codes only (ADR-0153 L6): never a name, a contact value or a
  // note. The reference itself is an opaque id, but the audit row carries only
  // whether one is set, not its value, so the trail holds no pointer into the
  // authority's records. The event carries the value for consumers.
  await recordAuditEvent(tx, {
    tenantId,
    ...(actorTenantUserId ? { actorTenantUserId } : {}),
    moduleKey: CRM_LEADS_MODULE_KEY,
    action: "crm_leads.consent_reference.change",
    resourceType: "crm_leads_consent_reference",
    resourceId: input.leadId,
    severity: "warning",
    message: "The consent authority changed a lead's consent reference.",
    attributes: {
      leadId: input.leadId,
      authorityKey: input.authorityKey,
      changeRef: input.changeRef,
      referenceSet: input.reference !== null,
      previousReferenceSet: current !== null && current.reference !== null,
      previousAuthorityKey: current?.authorityKey ?? null
    },
    ...(correlationId ? { correlationId } : {})
  });

  return { outcome: "recorded", recordedAt };
}
