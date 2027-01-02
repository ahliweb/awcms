import { fail, ok } from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../../../modules/logging/application/audit-log";
import {
  fetchNewsMediaObjectById,
  markNewsMediaObjectFailed
} from "../../../../../../../modules/media-library/application/media-object-directory";

const CANCEL_GUARD = {
  moduleKey: "media_library",
  activityCode: "media",
  action: "cancel" as const
};

/**
 * `POST /api/v1/media/news-images/upload-sessions/{id}/cancel` (Issue
 * #634) — aborts a still-`pending_upload` session (nothing was ever
 * verified/attached). Not high-risk enough to require `Idempotency-Key`:
 * it never touches R2, and a repeated call after the first naturally
 * resolves to a clean `409` (row is no longer `pending_upload`), matching
 * this repo's existing `verify`/`set_primary` precedent for actions
 * excluded from `HIGH_RISK_ACTIONS` (`identity-access/domain/access-control.ts`).
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => {
    const objectId = params.id;
    if (!objectId)
      return fail(400, "VALIDATION_ERROR", "Upload session id is required.");

    return { objectId };
  },
  authorize: CANCEL_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { objectId } = prepared;
    const correlationId = locals.correlationId;

    const row = await fetchNewsMediaObjectById(tx, tenantId, objectId);

    if (!row) {
      return fail(404, "RESOURCE_NOT_FOUND", "Upload session not found.");
    }

    if (row.status !== "pending_upload") {
      return fail(
        409,
        "INVALID_STATUS_TRANSITION",
        `Cannot cancel an upload session in status "${row.status}".`
      );
    }

    const cancelled = await markNewsMediaObjectFailed(tx, tenantId, objectId);

    if (!cancelled) {
      return fail(
        409,
        "INVALID_STATUS_TRANSITION",
        "Upload session state changed concurrently; retry."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "media_library",
      action: "news_media.object.upload_cancelled",
      resourceType: "news_media_object",
      resourceId: objectId,
      severity: "info",
      message: `News media upload session cancelled: ${row.objectKey}.`,
      attributes: { objectKey: row.objectKey },
      correlationId
    });

    return ok(cancelled);
  }
});
