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
import { triggerOrResumeRebuild } from "../../../../../../../modules/reporting/application/projection-rebuild";
import {
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH
} from "../../../../../../../modules/reporting/domain/operator-input-bounds";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../../lib/security/request-body-limit";

const IDEMPOTENCY_SCOPE = "reporting_projection_rebuild";

type RebuildRequestBody = { reason?: unknown };

type RebuildPrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  body: RebuildRequestBody;
};

/**
 * `POST /api/v1/reports/projections/{key}/rebuild` (Issue #753) — trigger
 * a full rebuild, or return the already-`'running'` rebuild if one exists
 * (idempotent-by-design at the domain layer via migration 069's partial
 * unique index — see `application/projection-rebuild.ts`'s header comment
 * — ADDITIONALLY guarded here by the ordinary `Idempotency-Key` HTTP
 * mutation contract every high-risk endpoint in this repo uses). High-risk
 * (`AccessAction.rebuild`), reason-required (matches the `replay`/legal-
 * hold precedent), audited `warning`.
 *
 * ADR-0193 step 4: a `costly_write` (it starts a build) on `defineTenantRoute`,
 * so it carries the strict class budget and fails closed when the shared
 * limiter is down.
 */
export const POST = defineTenantRoute<RebuildPrepared>({
  workClass: "interactive",
  rateLimit: { class: "costly_write" },
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<RebuildRequestBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      idempotencyKey: request.headers.get("idempotency-key"),
      malformed: Boolean(bodyRead.malformed),
      body: (bodyRead.value ?? {}) as RebuildRequestBody
    };
  },
  authorize: {
    moduleKey: "reporting",
    activityCode: "projections",
    action: "rebuild"
  },
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const { idempotencyKey, body } = prepared;
    const key = params.key;
    const correlationId = locals.correlationId;

    if (!key) {
      return fail(400, "VALIDATION_ERROR", "Projection key is required.");
    }

    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const descriptor = findProjectionDescriptor(key);
    const requestHash = computeRequestHash({ ...body, key, action: "rebuild" });

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (prepared.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    if (
      reason.length < MIN_REASON_LENGTH ||
      reason.length > MAX_REASON_LENGTH
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `reason must be ${MIN_REASON_LENGTH}-${MAX_REASON_LENGTH} characters.`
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

    const { run, resumed } = await triggerOrResumeRebuild(
      tx,
      tenantId,
      descriptor,
      {
        requestedBy: auth.context.tenantUserId,
        reason,
        correlationId
      }
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "reporting",
      action: "reporting.projection.rebuild_triggered",
      resourceType: "reporting_projection",
      resourceId: descriptor.key,
      severity: "warning",
      message: resumed
        ? `Rebuild of "${descriptor.key}" was already running — returned the existing run instead of resetting progress.`
        : `Rebuild of "${descriptor.key}" triggered.`,
      attributes: { runId: run.id, resumed, reason },
      correlationId
    });

    const successResponse = ok({ rebuild: run, resumed });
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
