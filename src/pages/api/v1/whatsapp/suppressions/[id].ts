import {
  LEGAL_HOLD_ACTIVE_CODE,
  legalHoldGuardPortAdapter
} from "../../../../../lib/retention/manual-erasure-legal-hold";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { deleteSuppression } from "../../../../../modules/whatsapp-delivery/application/whatsapp-consent-directory";
import { isWhatsappRecordId } from "../../../../../modules/whatsapp-delivery/domain/whatsapp-record-id";

/**
 * `DELETE /api/v1/whatsapp/suppressions/{id}` (Issue #963) — a hard delete: a
 * suppression is a live operational flag, not master data with a restore
 * workflow. High-risk (`delete` is) because it RESUMES sending to a number that
 * was stopped, so it is audited at warning severity with the original reason.
 * Not idempotency-keyed: a second call finds nothing and answers 404.
 *
 * A legal hold wins: `409 LEGAL_HOLD_ACTIVE`, the entry stays and the refusal
 * is audited.
 */
export const DELETE = defineTenantRoute({
  workClass: "interactive",
  authorize: {
    moduleKey: "whatsapp_delivery",
    activityCode: "suppressions",
    action: "delete"
  },
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const suppressionId = params.id;

    if (!isWhatsappRecordId(suppressionId)) {
      return fail(400, "VALIDATION_FAILED", "Suppression id must be a uuid.");
    }

    const deleted = await deleteSuppression(
      tx,
      tenantId,
      suppressionId,
      legalHoldGuardPortAdapter
    );

    if (!deleted) {
      return fail(404, "RESOURCE_NOT_FOUND", "Suppression entry not found.");
    }

    if (deleted === "held") {
      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "whatsapp_delivery",
        action: "whatsapp_suppression.delete_refused_legal_hold",
        resourceType: "whatsapp_suppression",
        resourceId: suppressionId,
        severity: "warning",
        message: "Suppression removal refused: an active legal hold applies.",
        correlationId: locals.correlationId
      });

      return fail(
        409,
        LEGAL_HOLD_ACTIVE_CODE,
        "An active legal hold applies to this data, so it cannot be removed. Release the hold first."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "whatsapp_delivery",
      action: "whatsapp_suppression.deleted",
      resourceType: "whatsapp_suppression",
      resourceId: suppressionId,
      severity: "warning",
      message: `Suppression entry removed: reason=${deleted.reason}.`,
      attributes: { reason: deleted.reason },
      correlationId: locals.correlationId
    });

    return ok({ id: suppressionId, deleted: true });
  }
});
