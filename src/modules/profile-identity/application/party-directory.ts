import { recordAuditEvent } from "../../logging/application/audit-log";
import type {
  CreatePartyInput,
  UpdatePartyInput
} from "../domain/party-validation";
import type { PartyRecordForProjection } from "../domain/projection";

const AUDIT_MODULE_KEY = "profile_identity";
const AUDIT_RESOURCE_TYPE = "profile";

type PartyRow = {
  id: string;
  tenant_id: string;
  profile_type: string;
  display_name: string;
  legal_name: string | null;
  status: string;
  verification_status: string;
  risk_level: string;
  merged_into_profile_id: string | null;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  updated_by: string | null;
  deleted_at: Date | null;
  deleted_by: string | null;
  delete_reason: string | null;
  restored_at: Date | null;
  restored_by: string | null;
};

function toRecord(row: PartyRow): PartyRecordForProjection {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    profileType: row.profile_type,
    displayName: row.display_name,
    legalName: row.legal_name,
    status: row.status,
    verificationStatus: row.verification_status,
    riskLevel: row.risk_level,
    mergedIntoProfileId: row.merged_into_profile_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    deleteReason: row.delete_reason,
    restoredAt: row.restored_at,
    restoredBy: row.restored_by
  };
}

export async function createParty(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  input: CreatePartyInput,
  correlationId?: string
): Promise<PartyRecordForProjection> {
  const rows = (await tx`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name, legal_name, risk_level, created_by, updated_by)
    VALUES (
      ${tenantId}, ${input.profileType}, ${input.displayName}, ${input.legalName},
      ${input.riskLevel}, ${actorTenantUserId}, ${actorTenantUserId}
    )
    RETURNING id, tenant_id, profile_type, display_name, legal_name, status,
      verification_status, risk_level, merged_into_profile_id, created_at, updated_at,
      created_by, updated_by, deleted_at, deleted_by, delete_reason, restored_at, restored_by
  `) as PartyRow[];

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "create",
    resourceType: AUDIT_RESOURCE_TYPE,
    resourceId: record.id,
    message: `Profile created: ${record.profileType}.`,
    attributes: { profileType: record.profileType },
    correlationId
  });

  return record;
}

export async function fetchPartyById(
  tx: Bun.SQL,
  tenantId: string,
  profileId: string
): Promise<PartyRecordForProjection | null> {
  const rows = (await tx`
    SELECT id, tenant_id, profile_type, display_name, legal_name, status,
      verification_status, risk_level, merged_into_profile_id, created_at, updated_at,
      created_by, updated_by, deleted_at, deleted_by, delete_reason, restored_at, restored_by
    FROM awcms_profiles
    WHERE tenant_id = ${tenantId} AND id = ${profileId} AND deleted_at IS NULL
  `) as PartyRow[];

  return rows[0] ? toRecord(rows[0]) : null;
}

export type ListPartiesOptions = {
  profileType?: "person" | "organization";
  status?: string;
  query?: string;
  limit?: number;
};

export type ListPartiesResult = { items: PartyRecordForProjection[] };

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

export async function listParties(
  tx: Bun.SQL,
  tenantId: string,
  options: ListPartiesOptions = {}
): Promise<ListPartiesResult> {
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_LIST_LIMIT, 1),
    MAX_LIST_LIMIT
  );
  const likePattern = options.query ? `%${options.query.trim()}%` : null;
  const profileType = options.profileType ?? null;
  const status = options.status ?? null;

  const rows = (await tx`
    SELECT id, tenant_id, profile_type, display_name, legal_name, status,
      verification_status, risk_level, merged_into_profile_id, created_at, updated_at,
      created_by, updated_by, deleted_at, deleted_by, delete_reason, restored_at, restored_by
    FROM awcms_profiles
    WHERE tenant_id = ${tenantId}
      AND deleted_at IS NULL
      AND (${profileType}::text IS NULL OR profile_type = ${profileType})
      AND (${status}::text IS NULL OR status = ${status})
      AND (
        ${likePattern}::text IS NULL
        OR display_name ILIKE ${likePattern}
        OR legal_name ILIKE ${likePattern}
      )
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit}
  `) as PartyRow[];

  return { items: rows.map(toRecord) };
}

export async function updateParty(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  profileId: string,
  input: UpdatePartyInput,
  correlationId?: string
): Promise<PartyRecordForProjection | null> {
  const existing = await fetchPartyById(tx, tenantId, profileId);
  if (!existing) return null;

  const rows = (await tx`
    UPDATE awcms_profiles
    SET
      display_name = ${input.displayName ?? existing.displayName},
      legal_name = ${input.legalName !== undefined ? input.legalName : existing.legalName},
      risk_level = ${input.riskLevel ?? existing.riskLevel},
      verification_status = ${input.verificationStatus ?? existing.verificationStatus},
      status = ${input.status ?? existing.status},
      updated_by = ${actorTenantUserId},
      updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${profileId} AND deleted_at IS NULL
    RETURNING id, tenant_id, profile_type, display_name, legal_name, status,
      verification_status, risk_level, merged_into_profile_id, created_at, updated_at,
      created_by, updated_by, deleted_at, deleted_by, delete_reason, restored_at, restored_by
  `) as PartyRow[];

  if (rows.length === 0) return null;

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "update",
    resourceType: AUDIT_RESOURCE_TYPE,
    resourceId: record.id,
    message: "Profile updated.",
    attributes: { fields: Object.keys(input) },
    correlationId
  });

  return record;
}

/** The most link removals a profile delete audits one by one (the rest are counted). */
const MAX_AUDITED_LINK_REMOVALS = 50;

export async function softDeleteParty(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  profileId: string,
  reason: string,
  correlationId?: string
): Promise<boolean> {
  const rows = await tx`
    UPDATE awcms_profiles
    SET deleted_at = now(), deleted_by = ${actorTenantUserId}, delete_reason = ${reason}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${profileId} AND deleted_at IS NULL
    RETURNING id
  `;

  if (rows.length === 0) return false;

  // The entity links of a retired profile end with it (Issue #1678). A link
  // (for example a CRM lead's) is a profile referrer for `sql/940`, so a kept
  // link would hold the profile out of its 90-day anonymisation for as long as
  // the other record lives, silently overriding the human decision to delete.
  // A restore does not bring a link back: it was verified against a profile
  // that was live then, and must be recorded again.
  const links = (await tx`
    DELETE FROM awcms_profile_entity_links
    WHERE tenant_id = ${tenantId} AND profile_id = ${profileId}
    RETURNING id, module_key, entity_type, entity_id, method, provenance_ref,
              linked_by, created_at
  `) as {
    id: string;
    module_key: string;
    entity_type: string;
    entity_id: string;
    method: string | null;
    provenance_ref: string | null;
    linked_by: string | null;
    created_at: Date;
  }[];

  // One audit row per removed link, ids and codes only (never a name), so the
  // facts of each link survive its removal. Bounded: a profile with more links
  // than the cap audits the first ones, and the delete row carries the total
  // and how many were not audited one by one.
  for (const link of links.slice(0, MAX_AUDITED_LINK_REMOVALS)) {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId,
      moduleKey: AUDIT_MODULE_KEY,
      action: "entity_link.remove",
      resourceType: "profile_entity_link",
      resourceId: link.id,
      severity: "warning",
      message: "A profile entity link ended with its profile.",
      attributes: {
        profileId,
        linkedModuleKey: link.module_key,
        entityType: link.entity_type,
        entityId: link.entity_id,
        method: link.method,
        evidenceId: link.provenance_ref,
        linkedBy: link.linked_by,
        linkedAt: link.created_at.toISOString(),
        reason: "profile_deleted"
      },
      correlationId
    });
  }

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "delete",
    resourceType: AUDIT_RESOURCE_TYPE,
    resourceId: profileId,
    severity: "warning",
    message: "Profile soft-deleted.",
    attributes: {
      reason,
      entityLinksRemoved: links.length,
      entityLinksNotAudited: Math.max(
        0,
        links.length - MAX_AUDITED_LINK_REMOVALS
      )
    },
    correlationId
  });

  return true;
}

/**
 * The counterpart `softDeleteParty` shipped without (ADR-0058 §A).
 *
 * `sql/003` gave `awcms_profiles` `restored_at`/`restored_by` and an index on
 * `(tenant_id, deleted_at)`, and until this function existed nothing in the
 * repo could write either column — a soft-deleted profile was permanent, with
 * `profile_management.restore` seeded in the catalogue and enforced by nothing.
 *
 * The precondition lives in the `WHERE`, not in a read before the write, for
 * the same reason `canRestorePost` does: two concurrent restores that both read
 * `deleted_at IS NOT NULL` first would both proceed and write two "restored"
 * audit rows for one restoration. Zero rows affected is the 404.
 *
 * `delete_reason` is deliberately KEPT. It records why the profile was deleted,
 * which stays true after a restore and is the only trace of the deletion left
 * in the row once `deleted_at` is cleared; `restored_at` is what says the
 * deletion no longer holds.
 *
 * There is no `23505` path here, and that is a property of the schema rather
 * than luck: `awcms_profiles` carries no unique constraint at all, and this
 * write touches one table. The partial unique that a restore would normally
 * collide with (`awcms_profile_identifiers_dedup_key … WHERE deleted_at IS
 * NULL`) is on the identifier table, which `softDeleteParty` never cascaded to
 * — so a deleted profile's identifiers stayed live and there is nothing to
 * re-insert.
 */
/**
 * Restoring a profile whose names were anonymised (Issue #1843, ADR-0188).
 *
 * The autonomous 90-day job overwrites `display_name` and `legal_name` of a
 * profile that stayed soft-deleted. That cannot be undone, and a restore would
 * bring back a LIVE profile called "[erased]" that every screen then shows.
 * The restore is refused with this stable code (the route answers 409
 * `PROFILE_ANONYMIZED`) instead.
 */
export class ProfileAnonymizedError extends Error {
  readonly code = "PROFILE_ANONYMIZED";

  constructor() {
    super("The profile was anonymised and cannot be restored.");
    this.name = "ProfileAnonymizedError";
  }
}

export async function restoreParty(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  profileId: string,
  correlationId?: string
): Promise<PartyRecordForProjection | null> {
  const rows = (await tx`
    UPDATE awcms_profiles
    SET deleted_at = NULL, deleted_by = NULL,
        restored_at = now(), restored_by = ${actorTenantUserId},
        updated_by = ${actorTenantUserId}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${profileId} AND deleted_at IS NOT NULL
      AND display_name IS DISTINCT FROM '[erased]'
    RETURNING id, tenant_id, profile_type, display_name, legal_name, status,
      verification_status, risk_level, merged_into_profile_id, created_at, updated_at,
      created_by, updated_by, deleted_at, deleted_by, delete_reason, restored_at, restored_by
  `) as PartyRow[];

  if (rows.length === 0) {
    const erased = await tx`
      SELECT 1 FROM awcms_profiles
      WHERE tenant_id = ${tenantId} AND id = ${profileId}
        AND deleted_at IS NOT NULL AND display_name = '[erased]'
    `;

    if (erased.length > 0) throw new ProfileAnonymizedError();

    return null;
  }

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "restore",
    resourceType: AUDIT_RESOURCE_TYPE,
    resourceId: record.id,
    severity: "warning",
    message: "Profile restored.",
    attributes: { deleteReason: record.deleteReason },
    correlationId
  });

  return record;
}
