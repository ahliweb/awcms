/**
 * `CrmLeadRestrictionHoldPort` over the lead tables (Issue #2463, ADR-0203).
 * Imported by composition roots only. A merge keeps the profile link on the
 * lead it was made for, so both directions of a merge are answered: by the
 * merged lead's pointer and by the live (not reverted) merge records, which
 * stay when erasing the absorbed lead clears its pointer.
 */
import type { CrmLeadRestrictionHoldPort } from "../../_shared/ports/crm-lead-restriction-hold-port";

export const crmLeadRestrictionHoldPortAdapter: CrmLeadRestrictionHoldPort = {
  async listHeldLeadIds(tx, tenantId) {
    const rows = (await tx`
      WITH linked AS (
        SELECT k.entity_id AS id
        FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = ${tenantId}
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND pr.status IN ('requested', 'applied')
      )
      SELECT id FROM linked
      UNION
      SELECT l.merged_into_lead_id FROM awcms_crm_leads l
      WHERE l.tenant_id = ${tenantId} AND l.merged_into_lead_id IS NOT NULL
        AND l.id IN (SELECT id FROM linked)
      UNION
      SELECT l.id FROM awcms_crm_leads l
      WHERE l.tenant_id = ${tenantId}
        AND l.merged_into_lead_id IN (SELECT id FROM linked)
      UNION
      SELECT m.survivor_lead_id FROM awcms_crm_lead_merges m
      WHERE m.tenant_id = ${tenantId} AND m.reverted_at IS NULL
        AND m.absorbed_lead_id IN (SELECT id FROM linked)
      UNION
      SELECT m.absorbed_lead_id FROM awcms_crm_lead_merges m
      WHERE m.tenant_id = ${tenantId} AND m.reverted_at IS NULL
        AND m.survivor_lead_id IN (SELECT id FROM linked)
    `) as { id: string }[];

    return rows.map((row) => row.id);
  }
};
