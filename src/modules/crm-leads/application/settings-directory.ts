/**
 * The tenant switch and the merge-undo window (Issue #1166, ADR-0153 section 1
 * and O4), and the period after which the name and the contact points of a
 * converted lead are erased (Issue #2338). A tenant that never wrote a row is
 * OFF, for both.
 */
import type { SettingsPatch } from "../domain/crm-leads-validation";

type Sql = Bun.SQL;

export type CrmLeadsSettings = {
  enabled: boolean;
  mergeUndoHours: number;
  /** Months after the REPORTED end of the relationship; `null` = never erased. */
  retentionConvertedIdentityMonths: number | null;
  updatedAt: string | null;
};

const DEFAULT_SETTINGS: CrmLeadsSettings = {
  enabled: false,
  mergeUndoHours: 168,
  retentionConvertedIdentityMonths: null,
  updatedAt: null
};

export async function fetchSettings(
  tx: Sql,
  tenantId: string
): Promise<CrmLeadsSettings> {
  const rows = (await tx`
    SELECT enabled, merge_undo_hours, retention_converted_identity_months,
           updated_at
    FROM awcms_crm_leads_settings
    WHERE tenant_id = ${tenantId}
  `) as {
    enabled: boolean;
    merge_undo_hours: number;
    retention_converted_identity_months: number | null;
    updated_at: Date;
  }[];
  const row = rows[0];

  return row
    ? {
        enabled: row.enabled,
        mergeUndoHours: Number(row.merge_undo_hours),
        retentionConvertedIdentityMonths:
          row.retention_converted_identity_months,
        updatedAt: row.updated_at.toISOString()
      }
    : DEFAULT_SETTINGS;
}

export type UpdateSettingsResult =
  | {
      outcome: "updated";
      previous: CrmLeadsSettings;
      current: CrmLeadsSettings;
    }
  | { outcome: "mfa_required"; trigger: "switch_on" | "shorten" };

/**
 * `mfaRefused`: the caller has no enrolled factor. Switching the erasure on or
 * shortening its period leads to a loss nobody can undo, so those two need one;
 * whether THIS patch is one of them is decided against the locked row.
 */
export async function updateSettings(
  tx: Sql,
  tenantId: string,
  actor: string,
  patch: SettingsPatch,
  mfaRefused: boolean
): Promise<UpdateSettingsResult> {
  // With no row yet there is nothing to lock and nothing to shorten: any period
  // is then a switch-on. Another request may create the row meanwhile, so the
  // upsert below writes only what this patch names.
  await tx`
    SELECT 1 FROM awcms_crm_leads_settings
    WHERE tenant_id = ${tenantId} FOR UPDATE
  `;
  const previous = await fetchSettings(tx, tenantId);
  const before = previous.retentionConvertedIdentityMonths;
  const months =
    patch.retentionConvertedIdentityMonths === undefined
      ? before
      : patch.retentionConvertedIdentityMonths;

  if (mfaRefused && months !== null) {
    if (before === null)
      return { outcome: "mfa_required", trigger: "switch_on" };
    if (months < before) return { outcome: "mfa_required", trigger: "shorten" };
  }

  const enabled = patch.enabled ?? previous.enabled;
  const mergeUndoHours = patch.mergeUndoHours ?? previous.mergeUndoHours;

  await tx`
    INSERT INTO awcms_crm_leads_settings
      (tenant_id, enabled, merge_undo_hours,
       retention_converted_identity_months, updated_at, updated_by)
    VALUES (${tenantId}, ${enabled}, ${mergeUndoHours}, ${months}, now(), ${actor})
    ON CONFLICT (tenant_id) DO UPDATE
      SET enabled = CASE WHEN ${patch.enabled !== undefined}
            THEN EXCLUDED.enabled ELSE awcms_crm_leads_settings.enabled END,
          merge_undo_hours = CASE WHEN ${patch.mergeUndoHours !== undefined}
            THEN EXCLUDED.merge_undo_hours
            ELSE awcms_crm_leads_settings.merge_undo_hours END,
          retention_converted_identity_months =
            CASE WHEN ${patch.retentionConvertedIdentityMonths !== undefined}
            THEN EXCLUDED.retention_converted_identity_months
            ELSE awcms_crm_leads_settings.retention_converted_identity_months END,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by
  `;

  return {
    outcome: "updated",
    previous,
    current: await fetchSettings(tx, tenantId)
  };
}
