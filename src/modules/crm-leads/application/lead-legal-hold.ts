/**
 * Whether a legal hold stops a manual erasure of a lead's data. The same rule
 * as the retention sweep applies in SQL (`sql/981`, ADR-0189 decision 7): a
 * tenant-wide hold, or a hold on a `crm_leads.*` descriptor.
 *
 * The guard takes the tenant's shared retention lock for the rest of `tx`, so
 * ask inside the transaction that erases, before the first write.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";

/** Every `dataLifecycle` descriptor of this module; a test keeps it complete. */
export const CRM_LEADS_LIFECYCLE_KEYS = [
  "crm_leads.leads",
  "crm_leads.contact_link_evidence"
] as const;

export async function isLeadErasureHeld(
  tx: Bun.SQL,
  tenantId: string,
  guard: LegalHoldGuardPort
): Promise<boolean> {
  for (const key of CRM_LEADS_LIFECYCLE_KEYS) {
    if (await guard.isDescriptorHeld(tx, tenantId, key)) return true;
  }

  return false;
}
