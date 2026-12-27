/**
 * The `CrmLeadPort` adapter (Issue #1166, ADR-0153 section 6). A thin seam over
 * the same functions the HTTP routes call, so a conversion confirmed through
 * the port and one confirmed over HTTP are the same write. See the port file
 * for the authorization contract (the composition root authorizes and audits).
 */
import {
  FieldEncryptionError,
  decryptFieldToString,
  type KeyRing
} from "../../../lib/security/field-encryption";
import type {
  CrmLeadContactDestination,
  CrmLeadConversionOutcome,
  CrmLeadPort,
  CrmLeadReversalOutcome,
  CrmLeadState
} from "../../_shared/ports/crm-lead-port";
import { CONTACT_POINT_AAD_PURPOSE } from "../domain/crm-leads-constants";
import {
  validateConversion,
  validateReverseConversion,
  isUuid
} from "../domain/crm-leads-validation";
import {
  listActiveContactLinks,
  listLeadIdsLinkedToContact
} from "./contact-link-evidence-directory";
import { readLead } from "./lead-directory";
import { recordConversion, reverseConversion } from "./lead-lifecycle";
import { recordRelationshipEnd } from "./relationship-end-directory";

/** Each id costs one call of a database function (sql/1081). */
const MAX_IDENTITY_ERASED_IDS = 1000;

/**
 * `ring` is an ARGUMENT and never read here: jobs import this file, and no job
 * is given the contact keys. Without it `resolveContactDestination` answers
 * `keys_unavailable`; `crm-lead-contact-port-adapter.ts` supplies it.
 */
export function createCrmLeadPortAdapter(ring?: KeyRing): CrmLeadPort {
  return {
    async readLeadState(tx, tenantId, leadId): Promise<CrmLeadState | null> {
      if (!isUuid(leadId)) return null;

      const lead = await readLead(tx, tenantId, leadId.toLowerCase());

      if (!lead || lead.deletedAt) return null;

      const first = (await tx`
        SELECT id, source_kind FROM awcms_crm_lead_source_touches
        WHERE tenant_id = ${tenantId} AND lead_id = ${lead.id}
          AND touch_number = 1
      `) as { id: string; source_kind: string }[];
      const erased = (await tx`
        SELECT identity_erased_at FROM awcms_crm_leads
        WHERE tenant_id = ${tenantId} AND id = ${lead.id}
      `) as { identity_erased_at: Date | null }[];

      return {
        leadId: lead.id,
        pipelineId: lead.pipelineId,
        stageKey: lead.stageKey,
        stageCategory: lead.stageCategory,
        status: lead.status,
        mergedIntoLeadId: lead.mergedIntoLeadId,
        ownerTenantUserId: lead.ownerTenantUserId,
        firstSourceKind: first[0]?.source_kind ?? null,
        firstTouchId: first[0]?.id ?? null,
        externalCustomerRef: lead.externalCustomerRef,
        identityErasedAt: erased[0]?.identity_erased_at ?? null,
        version: lead.version
      };
    },

    async listLeadIdsLinkedToContact(
      tx,
      tenantId,
      channelAccountId,
      contactRef
    ): Promise<string[]> {
      // The same shapes the link table enforces (sql/464): anything else cannot
      // match a recorded link, so it is answered "no leads" without a query.
      if (
        !isUuid(channelAccountId) ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(contactRef)
      ) {
        return [];
      }

      return listLeadIdsLinkedToContact(
        tx,
        tenantId,
        channelAccountId.toLowerCase(),
        contactRef
      );
    },

    async listActiveContactLinks(tx, tenantId, request) {
      const after = request.after;

      // A key that is not a link's own shape cannot continue a page: answered
      // from the start would loop a caller, so it ends the walk instead.
      if (
        after &&
        (!isUuid(after.channelAccountId) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(after.contactRef))
      ) {
        return { links: [], next: null };
      }

      return listActiveContactLinks(
        tx,
        tenantId,
        after
          ? {
              channelAccountId: after.channelAccountId.toLowerCase(),
              contactRef: after.contactRef
            }
          : null,
        request.limit
      );
    },

    async listErasedLeadIds(tx, tenantId, leadIds): Promise<string[]> {
      const asked = [
        ...new Set(leadIds.filter(isUuid).map((id) => id.toLowerCase()))
      ];

      if (asked.length === 0) return [];

      // The background role reads these columns (sql/970) and no other of a lead.
      const kept = (await tx`
        SELECT id FROM awcms_crm_leads
        WHERE tenant_id = ${tenantId}
          AND id = ANY(${tx.array(asked, "uuid")})
          AND status <> 'anonymized'
      `) as { id: string }[];
      const known = new Set(kept.map((lead) => lead.id));

      return asked.filter((id) => !known.has(id));
    },

    async listIdentityErasedLeadIds(tx, tenantId, leadIds): Promise<string[]> {
      // Refused, not cut: an id left out would read as "not erased".
      if (leadIds.length > MAX_IDENTITY_ERASED_IDS) {
        throw new RangeError(
          `listIdentityErasedLeadIds takes at most ${MAX_IDENTITY_ERASED_IDS} lead ids`
        );
      }

      const asked = [
        ...new Set(leadIds.filter(isUuid).map((id) => id.toLowerCase()))
      ];

      if (asked.length === 0) return [];

      // The background role may ask yes or no for one lead (sql/1081).
      const erased = (await tx`
        SELECT a.id FROM unnest(${tx.array(asked, "uuid")}::uuid[]) AS a (id)
        WHERE awcms_crm_lead_identity_erased(${tenantId}, a.id)
      `) as { id: string }[];

      return erased.map((lead) => lead.id);
    },

    async resolveContactDestination(
      tx,
      tenantId,
      request
    ): Promise<CrmLeadContactDestination> {
      const { kind, contactPointId } = request;

      if (
        !isUuid(request.leadId) ||
        (kind !== "email" && kind !== "phone") ||
        (contactPointId !== undefined && !isUuid(contactPointId))
      ) {
        return { outcome: "input_invalid" };
      }

      if (!ring) return { outcome: "keys_unavailable" };

      const leadId = request.leadId.toLowerCase();
      // Every change of a lead or of its contact points takes this row FOR
      // UPDATE first, so it waits until the caller's transaction ends.
      const leads = (await tx`
        SELECT status, deleted_at FROM awcms_crm_leads
        WHERE tenant_id = ${tenantId} AND id = ${leadId}
        FOR SHARE
      `) as { status: string; deleted_at: Date | null }[];
      const lead = leads[0];

      if (!lead || lead.deleted_at) return { outcome: "not_found" };
      if (lead.status !== "open") return { outcome: "not_open" };

      const wanted = contactPointId?.toLowerCase() ?? null;
      const live = (await tx`
        SELECT id, value_encrypted FROM awcms_crm_lead_contact_points
        WHERE tenant_id = ${tenantId} AND lead_id = ${leadId} AND kind = ${kind}
          AND revoked_at IS NULL AND erased_at IS NULL
          AND (${wanted}::uuid IS NULL OR id = ${wanted}::uuid)
        ORDER BY created_at DESC, id DESC
      `) as { id: string; value_encrypted: string }[];
      const point = live[0];

      if (!point) return { outcome: "no_contact" };

      if (live.length > 1) {
        return {
          outcome: "ambiguous",
          contactPointIds: live.map((candidate) => candidate.id)
        };
      }

      try {
        return {
          outcome: "resolved",
          contactPointId: point.id,
          kind,
          value: decryptFieldToString(
            point.value_encrypted,
            { purpose: CONTACT_POINT_AAD_PURPOSE, tenantId, rowId: point.id },
            ring
          )
        };
      } catch (error) {
        if (error instanceof FieldEncryptionError) {
          return { outcome: "undecryptable" };
        }

        throw error;
      }
    },

    // Never here: this file is imported by jobs that hold no key. The job that
    // does builds `crm-lead-erasure-notice-adapter.ts` (Issue #2378).
    async listLeadsNearingErasure() {
      return { ok: false, reason: "keys_unavailable" };
    },

    async confirmConversion(
      tx,
      tenantId,
      actor,
      request,
      correlationId = null
    ): Promise<CrmLeadConversionOutcome> {
      const validated = validateConversion({
        mode: "authority_confirmed",
        expectedVersion: request.expectedVersion,
        externalCustomerRef: request.externalCustomerRef,
        evidenceRef: request.evidenceRef,
        ...(request.toStageKey ? { toStageKey: request.toStageKey } : {}),
        occurredAt: request.occurredAt.toISOString()
      });

      if (!validated.valid || !isUuid(request.leadId)) {
        return { outcome: "input_invalid" };
      }

      const result = await recordConversion(
        tx,
        tenantId,
        actor,
        request.leadId.toLowerCase(),
        validated.value,
        { correlationId, actorTenantUserId: actor, idempotencyKey: null }
      );

      return result.outcome === "converted" || result.outcome === "replayed"
        ? { outcome: result.outcome, conversionId: result.conversionId }
        : { outcome: result.outcome };
    },

    async reverseConversion(
      tx,
      tenantId,
      actor,
      request,
      correlationId = null
    ): Promise<CrmLeadReversalOutcome> {
      const validated = validateReverseConversion({
        evidenceRef: request.evidenceRef,
        occurredAt: request.occurredAt.toISOString()
      });

      if (!validated.valid || !isUuid(request.conversionId)) {
        return { outcome: "input_invalid" };
      }

      const result = await reverseConversion(
        tx,
        tenantId,
        actor,
        request.conversionId.toLowerCase(),
        validated.value,
        { correlationId, actorTenantUserId: actor, idempotencyKey: null }
      );

      return result.outcome === "reversed" || result.outcome === "replayed"
        ? { outcome: result.outcome, conversionId: result.conversionId }
        : { outcome: result.outcome };
    },

    recordRelationshipEnd: (
      tx,
      tenantId,
      actor,
      request,
      correlationId = null
    ) => recordRelationshipEnd(tx, tenantId, actor, request, correlationId)
  };
}
