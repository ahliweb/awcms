/**
 * Business milestones (Issue #1680, ADR-0153 section 3): the tenant's catalogue
 * of milestone TYPES and the milestones RECORDED on a lead.
 *
 * - A type is data (a tenant-chosen code and label), created, relabelled and
 *   archived by a holder of `milestones.configure`; it is never deleted, and its
 *   code never changes. The catalogue carries no business scope and no lead, so
 *   it is configuration like the pipeline catalogue (ADR-0181 section 8).
 * - A recorded milestone belongs to a lead and is APPEND-ONLY (`sql/800`). It
 *   needs an open lead, an ACTIVE type, and an evidence reference when its type
 *   demands one; the type row is read `FOR SHARE`, so an archive (an UPDATE of
 *   the same row) cannot slip between the check and the insert. It has no scope
 *   of its own: the routes decide the caller's scope through the lead.
 * - Bounds: at most `MAX_MILESTONE_TYPES_PER_TENANT` types per tenant (counted
 *   under an advisory lock per tenant) and `MAX_MILESTONES_PER_LEAD` milestones
 *   per lead (counted under the lead's row lock), so no list needs a cursor.
 */
import {
  MAX_MILESTONE_TYPES_PER_TENANT,
  MAX_MILESTONES_PER_LEAD,
  type MilestoneTypeStatus
} from "../domain/crm-leads-constants";
import type {
  CreateMilestoneTypeInput,
  RecordMilestoneInput,
  UpdateMilestoneTypeInput
} from "../domain/crm-leads-validation";
import {
  lockLead,
  writeRefusal,
  type LeadWriteRefusal
} from "./lead-directory";

type Sql = Bun.SQL;

export type MilestoneTypeView = {
  id: string;
  code: string;
  label: string;
  requiresEvidence: boolean;
  status: MilestoneTypeStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
};

type TypeRow = {
  id: string;
  code: string;
  label: string;
  requires_evidence: boolean;
  status: MilestoneTypeStatus;
  version: number;
  created_at: Date;
  updated_at: Date;
};

function toTypeView(row: TypeRow): MilestoneTypeView {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    requiresEvidence: row.requires_evidence,
    status: row.status,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

/** The tenant's milestone types (active and archived), by code: at most `MAX_MILESTONE_TYPES_PER_TENANT`. */
export async function listMilestoneTypes(
  tx: Sql,
  tenantId: string
): Promise<MilestoneTypeView[]> {
  const rows = (await tx`
    SELECT id, code, label, requires_evidence, status, version, created_at, updated_at
    FROM awcms_crm_milestone_types
    WHERE tenant_id = ${tenantId}
    ORDER BY code
    LIMIT ${MAX_MILESTONE_TYPES_PER_TENANT}
  `) as TypeRow[];

  return rows.map(toTypeView);
}

export type CreateMilestoneTypeResult =
  | { outcome: "created"; type: MilestoneTypeView }
  | { outcome: "code_taken" }
  | { outcome: "limit_reached" };

export async function createMilestoneType(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: CreateMilestoneTypeInput
): Promise<CreateMilestoneTypeResult> {
  // Two concurrent creators of the same tenant take turns, so the count below
  // cannot be passed by both.
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`crm_leads:milestone_types:${tenantId}`}, 0))
  `;

  const counted = (await tx`
    SELECT count(*)::int AS count FROM awcms_crm_milestone_types
    WHERE tenant_id = ${tenantId}
  `) as { count: number }[];

  if ((counted[0]?.count ?? 0) >= MAX_MILESTONE_TYPES_PER_TENANT) {
    return { outcome: "limit_reached" };
  }

  const rows = (await tx`
    INSERT INTO awcms_crm_milestone_types
      (tenant_id, code, label, requires_evidence, created_by, updated_by)
    VALUES (${tenantId}, ${input.code}, ${input.label}, ${input.requiresEvidence},
            ${actor}, ${actor})
    ON CONFLICT (tenant_id, code) DO NOTHING
    RETURNING id, code, label, requires_evidence, status, version, created_at, updated_at
  `) as TypeRow[];

  return rows[0]
    ? { outcome: "created", type: toTypeView(rows[0]) }
    : { outcome: "code_taken" };
}

export type UpdateMilestoneTypeResult =
  | { outcome: "updated"; type: MilestoneTypeView; changed: string[] }
  | { outcome: "not_found" }
  | { outcome: "version_conflict"; currentVersion: number };

export async function updateMilestoneType(
  tx: Sql,
  tenantId: string,
  actor: string,
  typeId: string,
  input: UpdateMilestoneTypeInput
): Promise<UpdateMilestoneTypeResult> {
  const found = (await tx`
    SELECT id, code, label, requires_evidence, status, version, created_at, updated_at
    FROM awcms_crm_milestone_types
    WHERE tenant_id = ${tenantId} AND id = ${typeId}
    FOR UPDATE
  `) as TypeRow[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };

  if (current.version !== input.expectedVersion) {
    return { outcome: "version_conflict", currentVersion: current.version };
  }

  const changed: string[] = [];
  const label = input.label ?? current.label;
  const requiresEvidence = input.requiresEvidence ?? current.requires_evidence;
  const status = input.status ?? current.status;

  if (label !== current.label) changed.push("label");
  if (requiresEvidence !== current.requires_evidence) {
    changed.push("requiresEvidence");
  }
  if (status !== current.status) changed.push("status");

  if (changed.length === 0) {
    // Nothing differs: no write, no version bump, no audit row.
    return { outcome: "updated", type: toTypeView(current), changed };
  }

  const rows = (await tx`
    UPDATE awcms_crm_milestone_types
    SET label = ${label}, requires_evidence = ${requiresEvidence},
        status = ${status}, version = version + 1, updated_at = now(),
        updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${typeId}
    RETURNING id, code, label, requires_evidence, status, version, created_at, updated_at
  `) as TypeRow[];

  return { outcome: "updated", type: toTypeView(rows[0]!), changed };
}

export type LeadMilestoneView = {
  id: string;
  milestoneTypeId: string;
  typeCode: string;
  typeLabel: string;
  occurredAt: string;
  evidenceRef: string | null;
  recordedAt: string;
  recordedBy: string | null;
};

type MilestoneRow = {
  id: string;
  milestone_type_id: string;
  code: string;
  label: string;
  occurred_at: Date;
  evidence_ref: string | null;
  recorded_at: Date;
  recorded_by: string | null;
};

/** The milestones recorded on a lead, latest occurrence first: at most `MAX_MILESTONES_PER_LEAD`. */
export async function listLeadMilestones(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadMilestoneView[]> {
  const rows = (await tx`
    SELECT m.id, m.milestone_type_id, t.code, t.label, m.occurred_at,
           m.evidence_ref, m.recorded_at, m.recorded_by
    FROM awcms_crm_lead_milestones m
    JOIN awcms_crm_milestone_types t
      ON t.tenant_id = m.tenant_id AND t.id = m.milestone_type_id
    WHERE m.tenant_id = ${tenantId} AND m.lead_id = ${leadId}
    ORDER BY m.occurred_at DESC, m.id DESC
    LIMIT ${MAX_MILESTONES_PER_LEAD}
  `) as MilestoneRow[];

  return rows.map((row) => ({
    id: row.id,
    milestoneTypeId: row.milestone_type_id,
    typeCode: row.code,
    typeLabel: row.label,
    occurredAt: row.occurred_at.toISOString(),
    evidenceRef: row.evidence_ref,
    recordedAt: row.recorded_at.toISOString(),
    recordedBy: row.recorded_by
  }));
}

export type RecordMilestoneResult =
  | { outcome: "recorded"; milestoneId: string; recordedAt: string }
  | { outcome: "type_not_found" }
  | { outcome: "type_archived" }
  | { outcome: "evidence_required" }
  | { outcome: "limit_reached" }
  | LeadWriteRefusal;

export async function recordLeadMilestone(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  input: RecordMilestoneInput
): Promise<RecordMilestoneResult> {
  const lead = await lockLead(tx, tenantId, leadId);
  const refused = writeRefusal(lead, null);

  if (refused) return refused;

  // FOR SHARE: an archive is an UPDATE of this row and waits for us.
  const types = (await tx`
    SELECT status, requires_evidence FROM awcms_crm_milestone_types
    WHERE tenant_id = ${tenantId} AND id = ${input.milestoneTypeId}
    FOR SHARE
  `) as { status: MilestoneTypeStatus; requires_evidence: boolean }[];
  const type = types[0];

  if (!type) return { outcome: "type_not_found" };
  if (type.status !== "active") return { outcome: "type_archived" };
  if (type.requires_evidence && input.evidenceRef === null) {
    return { outcome: "evidence_required" };
  }

  const counted = (await tx`
    SELECT count(*)::int AS count FROM awcms_crm_lead_milestones
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
  `) as { count: number }[];

  if ((counted[0]?.count ?? 0) >= MAX_MILESTONES_PER_LEAD) {
    return { outcome: "limit_reached" };
  }

  const rows = (await tx`
    INSERT INTO awcms_crm_lead_milestones
      (tenant_id, lead_id, milestone_type_id, occurred_at, evidence_ref, recorded_by)
    VALUES (${tenantId}, ${leadId}, ${input.milestoneTypeId},
            ${input.occurredAt}, ${input.evidenceRef}, ${actor})
    RETURNING id, recorded_at
  `) as { id: string; recorded_at: Date }[];

  return {
    outcome: "recorded",
    milestoneId: rows[0]!.id,
    recordedAt: rows[0]!.recorded_at.toISOString()
  };
}
