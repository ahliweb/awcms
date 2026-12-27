/**
 * Whether a legal hold stops the erasure of a customer contact: a tenant-wide
 * hold, or a hold on a `telegram_engagement.*` descriptor.
 *
 * The guard takes the tenant's shared retention lock for the rest of `tx`, so
 * ask inside the transaction that erases, before the first write.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";

/** Every `dataLifecycle` descriptor of this module; a test keeps it complete. */
export const TELEGRAM_ENGAGEMENT_LIFECYCLE_KEYS = [
  "telegram_engagement.inbound",
  "telegram_engagement.messages",
  "telegram_engagement.endpoints",
  "telegram_engagement.contacts",
  "telegram_engagement.consents"
] as const;

export async function isContactErasureHeld(
  tx: Bun.SQL,
  tenantId: string,
  guard: LegalHoldGuardPort
): Promise<boolean> {
  for (const key of TELEGRAM_ENGAGEMENT_LIFECYCLE_KEYS) {
    if (await guard.isDescriptorHeld(tx, tenantId, key)) return true;
  }

  return false;
}
