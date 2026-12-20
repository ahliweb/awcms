import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../../modules/_shared/idempotency";
import { recordAuditEvent } from "../../../../../../../modules/logging/application/audit-log";
import { findProjectionDescriptor } from "../../../../../../../modules/reporting/application/projection-directory";
import {
  findRunningRebuild,
  requestRebuildCancellation
} from "../../../../../../../modules/reporting/application/rebuild-run-store";

const IDEMPOTENCY_SCOPE = "reporting_projection_rebuild_cancel";

/**
 * `POST /api/v1/reports/projections/{key}/rebuild/cancel` (Issue #753) —
 * requests cooperative cancellation of the currently-`'running'` rebuild
 * for this projection (a no-op, `404`, if none is running). Checked by
 * `application/projection-rebuild.ts`'s bounded-pass loop between passes
 * (same cooperative-cancellation model `runBoundedBatches`'s own `signal`
 * already uses) — the CURRENT in-flight pass always finishes, only the
 * NEXT one is skipped. On `defineTenantRoute` since ADR-0193 step 4
 * (default write rate limit; a cancellation is containment, not a build).
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  authorize: {
    moduleKey: "reporting",
    activityCode: "projections",
    action: "rebuild"
  },
  handler: async ({ tx, tenantId, auth, request, params, locals }) => {
    const key = params.key;
    const idempotencyKey = request.headers.get("idempotency-key");
    const correlationId = locals.correlationId;

    if (!key) {
      return fail(400, "VALIDATION_ERROR", "Projection key is required.");
    }

    const descriptor = findProjectionDescriptor(key);
    const requestHash = computeRequestHash({ key, action: "rebuild_cancel" });

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (!descriptor || descriptor.scope !== "tenant") {
      return fail(
        404,
        "NOT_FOUND",
        `No registered projection with key "${key}".`
      );
    }

    const existingIdempotency = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existingIdempotency) {
      if (existingIdempotency.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existingIdempotency.responseBody, {
        status: existingIdempotency.responseStatus
      });
    }

    const running = await findRunningRebuild(tx, tenantId, descriptor.key);
    if (!running) {
      return fail(
        404,
        "NOT_FOUND",
        `No running rebuild for projection "${descriptor.key}".`
      );
    }

    await requestRebuildCancellation(tx, tenantId, running.id);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "reporting",
      action: "reporting.projection.rebuild_cancel_requested",
      resourceType: "reporting_projection",
      resourceId: descriptor.key,
      severity: "warning",
      message: `Cancellation requested for rebuild "${running.id}" of "${descriptor.key}".`,
      attributes: { runId: running.id },
      correlationId
    });

    const successResponse = ok({
      rebuildId: running.id,
      cancelRequested: true
    });
    const successBody = await successResponse.clone().json();

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );

    return successResponse;
  }
});
