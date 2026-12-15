/**
 * `ProfileEntityLinkPort` adapter (capability `profile_entity_link` 1.0.0): the
 * only writer of `awcms_profile_entity_links` (Issue #1678). See
 * `_shared/ports/profile-entity-link-port.ts` for the contract.
 */
import type {
  ProfileEntityLinkMethod,
  ProfileEntityLinkPort,
  ProfileEntityLinkRef
} from "../../_shared/ports/profile-entity-link-port";

type LinkRow = {
  id: string;
  entity_id: string;
  profile_id: string;
  method: string;
  provenance_ref: string;
  linked_by: string;
  created_at: Date;
};

function toRef(row: LinkRow): ProfileEntityLinkRef {
  return {
    id: row.id,
    entityId: row.entity_id,
    profileId: row.profile_id,
    method: row.method as ProfileEntityLinkMethod,
    provenanceRef: row.provenance_ref,
    linkedBy: row.linked_by,
    linkedAt: row.created_at.toISOString()
  };
}

const COLUMNS =
  "id, entity_id, profile_id, method, provenance_ref, linked_by, created_at";

export function createProfileEntityLinkPortAdapter(): ProfileEntityLinkPort {
  return {
    async link(tx, tenantId, input) {
      // FOR SHARE: a soft delete or a merge of the profile takes the row lock
      // first, so a link is never recorded against a profile being retired.
      const profile = (await tx`
        SELECT 1 AS present FROM awcms_profiles
        WHERE tenant_id = ${tenantId} AND id = ${input.profileId}
          AND deleted_at IS NULL AND merged_into_profile_id IS NULL
          AND status <> 'merged'
        FOR SHARE
      `) as { present: number }[];

      if (!profile[0]) return { outcome: "not_found" };

      const inserted = (await tx`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id,
           link_role, method, provenance_ref, linked_by)
        VALUES
          (${tenantId}, ${input.profileId}, ${input.moduleKey},
           ${input.entityType}, ${input.entityId}, 'related', ${input.method},
           ${input.provenanceRef}, ${input.actor})
        ON CONFLICT (tenant_id, module_key, entity_type, entity_id) DO NOTHING
        RETURNING ${tx.unsafe(COLUMNS)}
      `) as LinkRow[];

      if (inserted[0]) return { outcome: "linked", link: toRef(inserted[0]) };

      const existing = (await tx`
        SELECT ${tx.unsafe(COLUMNS)} FROM awcms_profile_entity_links
        WHERE tenant_id = ${tenantId} AND module_key = ${input.moduleKey}
          AND entity_type = ${input.entityType} AND entity_id = ${input.entityId}
      `) as LinkRow[];
      const row = existing[0];

      if (row && row.profile_id === input.profileId) {
        return { outcome: "duplicate", link: toRef(row) };
      }

      return { outcome: "entity_already_linked" };
    },

    async unlink(tx, tenantId, moduleKey, entityType, entityId) {
      const removed = (await tx`
        DELETE FROM awcms_profile_entity_links
        WHERE tenant_id = ${tenantId} AND module_key = ${moduleKey}
          AND entity_type = ${entityType} AND entity_id = ${entityId}
        RETURNING ${tx.unsafe(COLUMNS)}
      `) as LinkRow[];

      return removed[0] ? toRef(removed[0]) : null;
    },

    async unlinkByProvenance(
      tx,
      tenantId,
      moduleKey,
      entityType,
      provenanceRef
    ) {
      const removed = (await tx`
        DELETE FROM awcms_profile_entity_links
        WHERE tenant_id = ${tenantId} AND module_key = ${moduleKey}
          AND entity_type = ${entityType} AND provenance_ref = ${provenanceRef}
        RETURNING ${tx.unsafe(COLUMNS)}
      `) as LinkRow[];

      return removed[0] ? toRef(removed[0]) : null;
    },

    async getByEntity(tx, tenantId, moduleKey, entityType, entityId) {
      const rows = (await tx`
        SELECT ${tx.unsafe(COLUMNS)} FROM awcms_profile_entity_links
        WHERE tenant_id = ${tenantId} AND module_key = ${moduleKey}
          AND entity_type = ${entityType} AND entity_id = ${entityId}
      `) as LinkRow[];

      return rows[0] ? toRef(rows[0]) : null;
    }
  };
}
