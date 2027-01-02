/**
 * Ends a staff chat binding again in a restored database (ADR-0210, Issue
 * #2437), inside the caller's transaction, through the one revocation path: the
 * chat ciphertext is erased and the waiting messages are cancelled. The list
 * carries no cause, so the binding shows `admin`.
 */
import { auditEndedBindings, endBindings } from "./telegram-bindings";

export async function replayTelegramBindingEnd(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  bindingId: string,
  correlationId: string
): Promise<"stopped" | "already" | "missing"> {
  const [row] = (await tx`
    SELECT status FROM awcms_telegram_bindings
    WHERE tenant_id = ${tenantId} AND id = ${bindingId}
    FOR UPDATE
  `) as { status: string }[];

  if (!row) return "missing";
  if (row.status !== "pending_confirmation" && row.status !== "active") {
    return "already";
  }

  const ended = await endBindings(tx, tenantId, { bindingId }, "admin", {
    actorTenantUserId
  });

  await auditEndedBindings(tx, tenantId, ended, "admin", {
    actorTenantUserId,
    correlationId
  });

  return "stopped";
}
