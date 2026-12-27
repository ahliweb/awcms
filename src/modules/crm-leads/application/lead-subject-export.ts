/**
 * The data subject's ACCESS export of ONE lead (Issue #1684, ADR-0153 section
 * 7 and T-P1; owner decision of 16 December 2026).
 *
 * A prospect is not a tenant member, so ADR-0094's per-member registry cannot
 * reach them (see `LEAD_PERSON_NOTE` in `module.ts`); a controller answers the
 * request through this read, exactly as it answers an erasure through
 * `anonymizeLead`: it verifies the person out of band, finds the lead
 * (`POST /leads/lookup`) and exports THAT lead.
 *
 * ## What leaves, and what does not
 *
 * Leaves: the lead's name and stage facts, its contact points in their stored
 * MASKED form (never decrypted: the reveal of Issue #2336 is a separate act, one
 * value at a time, with its own permission, limit and audit row), the source
 * attribution and its stated legal basis, the stage history without its free
 * text, the milestones without their evidence reference, the typed extension
 * values, the conversion facts, whether a consent reference and a canonical
 * profile link exist (ids only), the contact-link evidence facts, and the ids
 * of the leads related by merge.
 *
 * Withheld, and named in `withheld` so the report never claims more than it
 * holds: the TEXT of staff notes (free text written by staff, which may name a
 * third party; the controller reviews and releases it by hand), the decrypted
 * contact values, the opaque external customer reference (it points at the person's record in another system and may carry an identifier; fail-closed, like every other reference), every staff identifier (owner, author, actor stamps: other
 * people's data) and every free-text reason, note and evidence reference.
 *
 * ## No write, no replayable body
 *
 * This file only reads. The route stores NO response body for a replay (the
 * idempotency table lives 30 days outside the reach of an erasure): it re-reads
 * and audits again.
 */
import { fetchLeadView, type ContactPointView } from "./lead-directory";
import { listLeadExtensions } from "./extension-directory";
import { listLeadMilestones } from "./milestone-directory";
import { fetchLeadProfileLink } from "./profile-link-directory";

type Sql = Bun.SQL;

const iso = (value: Date | null): string | null => value?.toISOString() ?? null;

/** A hard ceiling on each list, far above what the write path allows. */
const LIST_CEILING = 500;

export type SubjectExportWithheld = {
  key:
    | "staff_note_text"
    | "contact_point_values"
    | "staff_identifiers"
    | "free_text"
    | "external_customer_ref";
  /** How many items were held back, where the item is countable; otherwise `null`. */
  count: number | null;
  reason: string;
};

export type LeadSubjectExport = {
  lead: {
    id: string;
    pipelineId: string;
    stageKey: string;
    stageCategory: string;
    stageEnteredAt: string;
    displayName: string | null;
    status: string;
    createdAt: string;
    updatedAt: string;
    deletedAt: string | null;
    anonymizedAt: string | null;
  };
  contactPoints: {
    id: string;
    kind: string;
    platform: string | null;
    masked: string | null;
    createdAt: string;
    revokedAt: string | null;
    erased: boolean;
  }[];
  sourceTouches: {
    touchNumber: number;
    sourceKind: string;
    campaignRef: string | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    landingPath: string | null;
    referrerHost: string | null;
    legalBasis: string | null;
    occurredAt: string;
    recordedAt: string;
  }[];
  transitions: {
    sequence: number;
    kind: string;
    fromStageKey: string | null;
    toStageKey: string;
    fromCategory: string | null;
    toCategory: string;
    occurredAt: string;
    /** `true` when a free-text reason is stored and was withheld. */
    reasonWithheld: boolean;
  }[];
  milestones: {
    id: string;
    typeCode: string;
    typeLabel: string;
    occurredAt: string;
    recordedAt: string;
    /** `true` when an evidence reference is stored and was withheld. */
    evidenceRefWithheld: boolean;
  }[];
  extensions: {
    key: string;
    label: string;
    type: string;
    archived: boolean;
    value: string | number | boolean;
    updatedAt: string;
  }[];
  conversions: {
    id: string;
    mode: string;
    occurredAt: string;
    recordedAt: string;
    reversedAt: string | null;
    reversalOccurredAt: string | null;
    /** `true` when a free-text note is stored and was withheld (the evidence references are always withheld). */
    noteWithheld: boolean;
  }[];
  /** Metadata only: never the text, never the author. */
  notes: {
    liveCount: number;
    erasedCount: number;
    items: { id: string; createdAt: string; erased: boolean }[];
  };
  consent: {
    /** Whether the consent authority wrote an opaque reference; the reference itself is never exported. */
    referencePresent: boolean;
  };
  profileLink: {
    profileId: string;
    evidenceId: string;
    method: string;
    linkedAt: string;
  } | null;
  contactLinkEvidence: {
    id: string;
    method: string;
    occurredAt: string;
    recordedAt: string;
    revokedAt: string | null;
    revokeReason: string | null;
    erased: boolean;
  }[];
  /** Leads of the SAME person by merge: each is a separate request, as for an erasure. */
  relatedLeads: {
    mergedIntoLeadId: string | null;
    absorbedLeadIds: string[];
  };
  withheld: SubjectExportWithheld[];
};

/** The counts the audit row may carry: numbers only, no value. */
export function subjectExportCounts(data: LeadSubjectExport): {
  contactPointCount: number;
  sourceTouchCount: number;
  transitionCount: number;
  milestoneCount: number;
  extensionCount: number;
  conversionCount: number;
  noteCount: number;
  contactLinkCount: number;
  relatedLeadCount: number;
  withheldCount: number;
} {
  return {
    contactPointCount: data.contactPoints.length,
    sourceTouchCount: data.sourceTouches.length,
    transitionCount: data.transitions.length,
    milestoneCount: data.milestones.length,
    extensionCount: data.extensions.length,
    conversionCount: data.conversions.length,
    noteCount: data.notes.liveCount + data.notes.erasedCount,
    contactLinkCount: data.contactLinkEvidence.length,
    relatedLeadCount:
      data.relatedLeads.absorbedLeadIds.length +
      (data.relatedLeads.mergedIntoLeadId ? 1 : 0),
    withheldCount: data.withheld.length
  };
}

/**
 * Reads everything the export carries for one lead, or `null` when the lead
 * does not exist in the tenant. A soft-deleted, merged or anonymised lead is
 * still answered (a request stays answerable, as the erasure does); an
 * anonymised one simply holds nothing personal any more.
 */
export async function readLeadSubjectExport(
  tx: Sql,
  tenantId: string,
  leadId: string,
  /**
   * Whether the caller may reach ANOTHER lead (the scope decision of ADR-0181
   * for this key). Every related lead id is filtered through it, so a confined
   * caller never receives the id of a lead outside their scope, even if a
   * merge could one day cross pipelines. A hidden id is dropped without a
   * trace: no count, no marker (either would tell that it exists). The default
   * is for a tenant-wide caller.
   */
  canSeeLead: (otherLeadId: string) => Promise<boolean> = async () => true
): Promise<LeadSubjectExport | null> {
  const view = await fetchLeadView(tx, tenantId, leadId);

  if (!view) return null;

  const touches = (await tx`
    SELECT touch_number, source_kind, campaign_ref, utm_source, utm_medium,
           utm_campaign, landing_path, referrer_host, legal_basis, occurred_at,
           recorded_at
    FROM awcms_crm_lead_source_touches
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY touch_number
    LIMIT ${LIST_CEILING}
  `) as {
    touch_number: number;
    source_kind: string;
    campaign_ref: string | null;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    landing_path: string | null;
    referrer_host: string | null;
    legal_basis: string | null;
    occurred_at: Date;
    recorded_at: Date;
  }[];
  const transitions = (await tx`
    SELECT sequence, kind, from_stage_key, to_stage_key, from_category,
           to_category, occurred_at, (reason IS NOT NULL) AS has_reason
    FROM awcms_crm_lead_transitions
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY sequence
    LIMIT ${LIST_CEILING}
  `) as {
    sequence: number;
    kind: string;
    from_stage_key: string | null;
    to_stage_key: string;
    from_category: string | null;
    to_category: string;
    occurred_at: Date;
    has_reason: boolean;
  }[];
  const conversions = (await tx`
    SELECT id, mode, occurred_at, recorded_at,
           reversed_at, reversal_occurred_at,
           (external_customer_ref IS NOT NULL) AS has_customer_ref,
           (note IS NOT NULL) AS has_note
    FROM awcms_crm_lead_conversions
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY recorded_at, id
    LIMIT ${LIST_CEILING}
  `) as {
    id: string;
    mode: string;
    has_customer_ref: boolean;
    occurred_at: Date;
    recorded_at: Date;
    reversed_at: Date | null;
    reversal_occurred_at: Date | null;
    has_note: boolean;
  }[];
  // Metadata only. The body, the author and the erasure reason are not selected.
  const notes = (await tx`
    SELECT id, created_at, (erased_at IS NOT NULL) AS erased
    FROM awcms_crm_lead_notes
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY created_at DESC, id DESC
    LIMIT ${LIST_CEILING}
  `) as { id: string; created_at: Date; erased: boolean }[];
  const consent = (await tx`
    SELECT (consent_ref IS NOT NULL) AS present
    FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `) as { present: boolean }[];
  // The contact reference and the channel account are not selected: they name
  // the contact; the method and the dates are the facts the person may want.
  const evidence = (await tx`
    SELECT id, method, occurred_at, recorded_at, revoked_at, revoke_reason,
           (erased_at IS NOT NULL) AS erased
    FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY recorded_at, id
    LIMIT ${LIST_CEILING}
  `) as {
    id: string;
    method: string;
    occurred_at: Date;
    recorded_at: Date;
    revoked_at: Date | null;
    revoke_reason: string | null;
    erased: boolean;
  }[];
  const absorbed = (await tx`
    SELECT absorbed_lead_id FROM awcms_crm_lead_merges
    WHERE tenant_id = ${tenantId} AND survivor_lead_id = ${leadId}
      AND reverted_at IS NULL
    ORDER BY absorbed_lead_id
    LIMIT ${LIST_CEILING}
  `) as { absorbed_lead_id: string }[];
  const milestones = await listLeadMilestones(tx, tenantId, leadId);
  const extensions = await listLeadExtensions(tx, tenantId, leadId);
  const profileLink = await fetchLeadProfileLink(tx, tenantId, leadId);
  const liveNotes = notes.filter((note) => !note.erased);
  const visibleAbsorbed: string[] = [];

  for (const row of absorbed) {
    if (await canSeeLead(row.absorbed_lead_id)) {
      visibleAbsorbed.push(row.absorbed_lead_id);
    }
  }

  const visibleSurvivor =
    view.mergedIntoLeadId && (await canSeeLead(view.mergedIntoLeadId))
      ? view.mergedIntoLeadId
      : null;
  const customerRefCount =
    (view.externalCustomerRef !== null ? 1 : 0) +
    conversions.filter((row) => row.has_customer_ref).length;

  const lead = view;

  const withheld: SubjectExportWithheld[] = [
    {
      key: "staff_note_text",
      count: liveNotes.length,
      reason:
        "The text of staff notes is free text written by staff and may name a third party; the controller reviews it and releases it by hand."
    },
    {
      key: "contact_point_values",
      count: view.contactPoints.filter((point) => point.masked !== null).length,
      reason:
        "Contact points are exported in their stored masked form only; no capability to decrypt a contact value is admitted."
    },
    {
      key: "staff_identifiers",
      count: null,
      reason:
        "The owner, the authors and the actors of changes are staff members, whose data is not the subject's."
    },
    {
      key: "external_customer_ref",
      count: customerRefCount,
      reason:
        "The opaque customer reference written by the conversion authority points at the person's record in an external system and may carry a personal identifier; the controller confirms what it names and releases it by hand."
    },
    {
      key: "free_text",
      count: null,
      reason:
        "Free-text reasons, conversion notes and evidence references are withheld because they may name a third party or hold a personal identifier."
    }
  ];

  return {
    lead: {
      id: lead.id,
      pipelineId: lead.pipelineId,
      stageKey: lead.stageKey,
      stageCategory: lead.stageCategory,
      stageEnteredAt: lead.stageEnteredAt,
      displayName: lead.displayName,
      status: lead.status,
      createdAt: lead.createdAt,
      updatedAt: lead.updatedAt,
      deletedAt: lead.deletedAt,
      anonymizedAt: lead.anonymizedAt
    },
    contactPoints: view.contactPoints.map((point: ContactPointView) => ({
      id: point.id,
      kind: point.kind,
      platform: point.platform,
      masked: point.masked,
      createdAt: point.createdAt,
      revokedAt: point.revokedAt,
      erased: point.erased
    })),
    sourceTouches: touches.map((row) => ({
      touchNumber: Number(row.touch_number),
      sourceKind: row.source_kind,
      campaignRef: row.campaign_ref,
      utmSource: row.utm_source,
      utmMedium: row.utm_medium,
      utmCampaign: row.utm_campaign,
      landingPath: row.landing_path,
      referrerHost: row.referrer_host,
      legalBasis: row.legal_basis,
      occurredAt: row.occurred_at.toISOString(),
      recordedAt: row.recorded_at.toISOString()
    })),
    transitions: transitions.map((row) => ({
      sequence: Number(row.sequence),
      kind: row.kind,
      fromStageKey: row.from_stage_key,
      toStageKey: row.to_stage_key,
      fromCategory: row.from_category,
      toCategory: row.to_category,
      occurredAt: row.occurred_at.toISOString(),
      reasonWithheld: row.has_reason
    })),
    milestones: milestones.map((row) => ({
      id: row.id,
      typeCode: row.typeCode,
      typeLabel: row.typeLabel,
      occurredAt: row.occurredAt,
      recordedAt: row.recordedAt,
      evidenceRefWithheld: row.evidenceRef !== null
    })),
    extensions: extensions.map((row) => ({
      key: row.key,
      label: row.label,
      type: row.type,
      archived: row.archived,
      value: row.value,
      updatedAt: row.updatedAt
    })),
    conversions: conversions.map((row) => ({
      id: row.id,
      mode: row.mode,
      occurredAt: row.occurred_at.toISOString(),
      recordedAt: row.recorded_at.toISOString(),
      reversedAt: iso(row.reversed_at),
      reversalOccurredAt: iso(row.reversal_occurred_at),
      noteWithheld: row.has_note
    })),
    notes: {
      liveCount: liveNotes.length,
      erasedCount: notes.length - liveNotes.length,
      items: notes.map((note) => ({
        id: note.id,
        createdAt: note.created_at.toISOString(),
        erased: note.erased
      }))
    },
    consent: { referencePresent: consent[0]?.present === true },
    profileLink: profileLink
      ? {
          profileId: profileLink.profileId,
          evidenceId: profileLink.evidenceId,
          method: profileLink.method,
          linkedAt: profileLink.linkedAt
        }
      : null,
    contactLinkEvidence: evidence.map((row) => ({
      id: row.id,
      method: row.method,
      occurredAt: row.occurred_at.toISOString(),
      recordedAt: row.recorded_at.toISOString(),
      revokedAt: iso(row.revoked_at),
      revokeReason: row.revoke_reason,
      erased: row.erased
    })),
    relatedLeads: {
      mergedIntoLeadId: visibleSurvivor,
      absorbedLeadIds: visibleAbsorbed
    },
    withheld
  };
}
