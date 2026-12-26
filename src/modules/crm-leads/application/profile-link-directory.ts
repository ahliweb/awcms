/**
 * The optional lead-to-profile link (Issue #1678, ADR-0153 section 5 and N2,
 * owner decision O6).
 *
 * `crm_leads` never writes a `profile_identity` table and keeps NO profile column
 * (so there is no second copy that could drift): the link record lives in
 * `profile_identity`, written through `ProfileEntityLinkPort`, and every read
 * asks the port. This file only decides whether a link MAY be recorded:
 *
 * - the lead exists in the tenant, is not deleted, not anonymised and not merged;
 * - a LIVE `contact_link_evidence` row (not revoked, not erased) of THE SAME lead
 *   backs it, recorded by a method that rests on the customer's own act
 *   (`isProfileLinkMethod`): its id becomes the provenance reference and its
 *   method the method. A link a staff member made between a conversation and a
 *   lead is not enough (`evidence_not_accepted`, Issue #2331);
 * - the profile is live in the same tenant (the port decides).
 *
 * A missing lead, a missing or foreign evidence row and a missing, deleted,
 * merged or other-tenant profile all answer the SAME outcome (`not_found`).
 */
import { createProfileEntityLinkPortAdapter } from "../../profile-identity/application/profile-entity-link-port-adapter";
import type {
  ProfileEntityLinkMethod,
  ProfileEntityLinkRef
} from "../../_shared/ports/profile-entity-link-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { isProfileLinkMethod } from "../domain/contact-link-evidence";
import { CRM_LEADS_MODULE_KEY } from "../domain/crm-leads-constants";
import {
  PROFILE_LINK_ENTITY_TYPE,
  PROFILE_LINK_MODULE_KEY
} from "../domain/profile-link";

type Sql = Bun.SQL;

const port = createProfileEntityLinkPortAdapter();

export type ProfileLinkView = {
  id: string;
  leadId: string;
  profileId: string;
  method: ProfileEntityLinkMethod;
  evidenceId: string;
  linkedBy: string;
  linkedAt: string;
};

function toView(leadId: string, ref: ProfileEntityLinkRef): ProfileLinkView {
  return {
    id: ref.id,
    leadId,
    profileId: ref.profileId,
    method: ref.method,
    evidenceId: ref.provenanceRef,
    linkedBy: ref.linkedBy,
    linkedAt: ref.linkedAt
  };
}

export type LinkProfileResult =
  | { outcome: "linked" | "duplicate"; link: ProfileLinkView }
  | { outcome: "not_found" }
  | { outcome: "lead_merged" }
  | { outcome: "evidence_not_accepted" }
  | { outcome: "lead_already_linked" };

export async function linkLeadToProfile(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: { leadId: string; profileId: string; evidenceId: string }
): Promise<LinkProfileResult> {
  // FOR SHARE: the anonymising erasure takes FOR UPDATE on the same row first,
  // so a link is never recorded against a person being erased.
  const lead = (await tx`
    SELECT status, deleted_at FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId} AND id = ${input.leadId}
    FOR SHARE
  `) as { status: string; deleted_at: Date | null }[];
  const row = lead[0];

  if (!row || row.deleted_at !== null || row.status === "anonymized") {
    return { outcome: "not_found" };
  }

  const evidence = (await tx`
    SELECT method FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId} AND id = ${input.evidenceId}
      AND lead_id = ${input.leadId}
      AND revoked_at IS NULL AND erased_at IS NULL
    FOR SHARE
  `) as { method: string }[];

  if (!evidence[0]) return { outcome: "not_found" };

  if (row.status === "merged") return { outcome: "lead_merged" };

  const method = evidence[0].method;

  // The CHECK in sql/941 refuses these too, but as an unexplained error.
  if (!isProfileLinkMethod(method)) return { outcome: "evidence_not_accepted" };

  const result = await port.link(tx, tenantId, {
    moduleKey: PROFILE_LINK_MODULE_KEY,
    entityType: PROFILE_LINK_ENTITY_TYPE,
    entityId: input.leadId,
    profileId: input.profileId,
    method,
    provenanceRef: input.evidenceId,
    actor
  });

  if (result.outcome === "linked" || result.outcome === "duplicate") {
    return {
      outcome: result.outcome,
      link: toView(input.leadId, result.link)
    };
  }

  return result.outcome === "entity_already_linked"
    ? { outcome: "lead_already_linked" }
    : { outcome: "not_found" };
}

/** Removes the link of a lead. Allowed for a deleted or anonymised lead too: removing is the safe direction. */
export async function unlinkLeadFromProfile(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<ProfileLinkView | null> {
  const removed = await port.unlink(
    tx,
    tenantId,
    PROFILE_LINK_MODULE_KEY,
    PROFILE_LINK_ENTITY_TYPE,
    leadId
  );

  return removed ? toView(leadId, removed) : null;
}

export async function fetchLeadProfileLink(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<ProfileLinkView | null> {
  const link = await port.getByEntity(
    tx,
    tenantId,
    PROFILE_LINK_MODULE_KEY,
    PROFILE_LINK_ENTITY_TYPE,
    leadId
  );

  return link ? toView(leadId, link) : null;
}

export type ProfileLinkEndReason = "evidence_revoked" | "evidence_erased";

/**
 * The evidence is a precondition of the link: when the
 * `contact_link_evidence` row a profile link cites is revoked or erased, the
 * link ends in the SAME transaction, with one audit row per removed link (ids
 * and codes only). This is the ONE helper both application paths use (the
 * contact-link revoke route and the anonymising erasure); it MUST run BEFORE
 * the evidence row is updated. The database trigger of `sql/941` is the
 * backstop for paths that run no application code (the SQL retention sweep).
 */
export async function removeProfileLinksCitingEvidence(
  tx: Sql,
  tenantId: string,
  actor: string,
  evidenceIds: readonly string[],
  reason: ProfileLinkEndReason,
  correlationId?: string
): Promise<number> {
  let removedCount = 0;

  for (const evidenceId of evidenceIds) {
    const removed = await port.unlinkByProvenance(
      tx,
      tenantId,
      PROFILE_LINK_MODULE_KEY,
      PROFILE_LINK_ENTITY_TYPE,
      evidenceId
    );

    if (!removed) continue;

    removedCount += 1;
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor,
      moduleKey: CRM_LEADS_MODULE_KEY,
      action: "crm_leads.profile_link.revoke",
      resourceType: "crm_leads_profile_link",
      resourceId: removed.id,
      severity: "warning",
      message:
        "The link between a lead and a canonical profile ended with its evidence.",
      attributes: {
        leadId: removed.entityId,
        profileId: removed.profileId,
        evidenceId: removed.provenanceRef,
        method: removed.method,
        linkedBy: removed.linkedBy,
        linkedAt: removed.linkedAt,
        reason
      },
      ...(correlationId ? { correlationId } : {})
    });
  }

  return removedCount;
}
