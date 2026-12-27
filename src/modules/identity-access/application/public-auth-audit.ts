/**
 * Audit writer for the unauthenticated auth routes, where the tenant comes from
 * a header nothing has checked yet.
 */
import { log } from "../../../lib/logging/logger";
import {
  recordAuditEvent,
  type AuditEventInput
} from "../../logging/application/audit-log";

/**
 * Writes `event`, or only logs it when the tenant does not exist:
 * `awcms_audit_events.tenant_id` is a foreign key to `awcms_tenants`, so the
 * insert would abort the transaction and replace the route's answer with a 500.
 * Pass `tenantExists` when the caller has already read the tenant.
 */
export async function recordPublicAuthAuditEvent(
  tx: Bun.SQL,
  event: AuditEventInput,
  tenantExists?: boolean
): Promise<void> {
  const exists =
    tenantExists ??
    (await tx`SELECT 1 FROM awcms_tenants WHERE id = ${event.tenantId}`)
      .length > 0;

  if (!exists) {
    log("warning", `${event.moduleKey}.${event.action}.unknown_tenant`, {
      ...event.attributes,
      moduleKey: event.moduleKey,
      correlationId: event.correlationId
    });
    return;
  }

  await recordAuditEvent(tx, event);
}
