/**
 * Puts a suppression back into a restored database (ADR-0210 section 7, Issue
 * #2437), inside the caller's transaction. The list carries the stored hash of
 * the recipient and whether the suppression also holds security messages, never
 * the number. It only adds or widens, and removes nothing. The row gets the id
 * and time of the first one.
 */
import { parseRecipientHashKeys } from "../domain/whatsapp-recipient";
import { cancelWaitingMessagesForRecipient } from "./whatsapp-consent-directory";

export async function replayWhatsappSuppression(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  entry: {
    id: string;
    recipientHash: string;
    blocksSecurity: boolean;
    suppressedAt: string;
  },
  env: NodeJS.ProcessEnv
): Promise<"stopped" | "already" | "manual"> {
  const { recipientHash } = entry;
  const ring = parseRecipientHashKeys(env);
  const keyId = recipientHash.split(":")[0];

  // A hash under a key the application does not hold matches no number.
  if (!ring.ok || !ring.keys.some((key) => key.id === keyId)) return "manual";

  const [row] = (await tx`
    SELECT id, reason FROM awcms_whatsapp_suppressions
    WHERE tenant_id = ${tenantId} AND recipient_hash = ${recipientHash}
    FOR UPDATE
  `) as { id: string; reason: string }[];

  // Only a hard failure holds security messages.
  if (row && (!entry.blocksSecurity || row.reason === "hard_failure")) {
    return "already";
  }

  if (row) {
    await tx`
      UPDATE awcms_whatsapp_suppressions
      SET reason = 'hard_failure'
      WHERE tenant_id = ${tenantId} AND id = ${row.id}
    `;
  } else {
    await tx`
      INSERT INTO awcms_whatsapp_suppressions
        (id, tenant_id, recipient_hash, recipient_masked, reason, created_by,
         created_at)
      VALUES
        (${entry.id}, ${tenantId}, ${recipientHash},
         'repeated after a restore',
         ${entry.blocksSecurity ? "hard_failure" : "manual"},
         ${actorTenantUserId}, ${entry.suppressedAt}::timestamptz)
    `;
  }

  await cancelWaitingMessagesForRecipient(
    tx,
    tenantId,
    { primary: recipientHash, all: [recipientHash] },
    true,
    "suppressed"
  );

  return "stopped";
}
