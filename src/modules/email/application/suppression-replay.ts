/**
 * Puts a suppression back into a restored database (ADR-0210 section 7, Issue
 * #2437), inside the caller's transaction. The list carries the stored hash of
 * the address and how far the suppression reaches, never the address or the
 * reason. It only adds or widens: a row that reaches as far already is left as
 * it is, and nothing is removed. The row gets the id and time of the first one.
 */
import {
  emailRecipientHashKeyId,
  isLegacyEmailRecipientHash
} from "../domain/email-recipient-hash";
import { resolveEmailRecipientRing } from "../domain/email-recipient-ring-env";
import {
  suppressionBlocksPurpose,
  type SuppressionFacts
} from "../domain/suppression-policy";
import {
  lockEmailSuppressions,
  suppressQueuedMessages
} from "./suppression-directory";

export async function replayEmailSuppression(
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

  // A hash under a key the application does not hold matches no address.
  if (!isLegacyEmailRecipientHash(recipientHash)) {
    const ring = resolveEmailRecipientRing(env);
    const keyId = emailRecipientHashKeyId(recipientHash);

    if (!ring.ok || !ring.keys.some((key) => key.id === keyId)) {
      return "manual";
    }
  }

  const facts: SuppressionFacts = {
    reason: entry.blocksSecurity ? "manual" : "unsubscribed",
    source: "operator"
  };

  await lockEmailSuppressions(tx, tenantId);

  const [row] = (await tx`
    SELECT id, reason, source FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId} AND recipient_hash = ${recipientHash}
    FOR UPDATE
  `) as ({ id: string } & SuppressionFacts)[];

  if (
    row &&
    (!entry.blocksSecurity || suppressionBlocksPurpose(row, "security"))
  ) {
    return "already";
  }

  if (row) {
    await tx`
      UPDATE awcms_email_suppression_list
      SET reason = ${facts.reason}, source = ${facts.source},
          provider_event_id = NULL
      WHERE tenant_id = ${tenantId} AND id = ${row.id}
    `;
  } else {
    await tx`
      INSERT INTO awcms_email_suppression_list
        (id, tenant_id, recipient_hash, recipient_masked, reason, created_by,
         source, created_at)
      VALUES
        (${entry.id}, ${tenantId}, ${recipientHash},
         'repeated after a restore', ${facts.reason}, ${actorTenantUserId},
         ${facts.source}, ${entry.suppressedAt}::timestamptz)
    `;
  }

  await suppressQueuedMessages(tx, tenantId, { all: [recipientHash] }, [facts]);

  return "stopped";
}
