/**
 * Repeats the withdrawal of a marketing consent against a restored database
 * (ADR-0210, Issue #2437), inside the caller's transaction, through the same
 * withdrawal as the first time: waiting messages are cancelled too.
 */
import { withdrawMarketingConsent } from "./whatsapp-consent-directory";

export async function replayWhatsappConsentWithdrawal(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  consentId: string,
  options: { correlationId: string; env: NodeJS.ProcessEnv }
): Promise<"stopped" | "already" | "missing"> {
  const [row] = (await tx`
    SELECT status FROM awcms_whatsapp_consents
    WHERE tenant_id = ${tenantId} AND id = ${consentId}
    FOR UPDATE
  `) as { status: string }[];

  if (!row) return "missing";
  if (row.status === "withdrawn") return "already";

  await withdrawMarketingConsent(
    tx,
    tenantId,
    actorTenantUserId,
    consentId,
    options
  );

  return "stopped";
}
