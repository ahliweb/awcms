import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { recordCounter } from "../../../../../../lib/observability/metrics-port";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import { textFieldProblem } from "../../../../../../modules/_shared/body-fields";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { moderateComment } from "../../../../../../modules/comments/application/comment-moderation";
import {
  COMMENTS_MODERATION_ACTIVITY_CODE,
  COMMENTS_MODULE_KEY
} from "../../../../../../modules/comments/domain/comments-permissions";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";

/**
 * `POST /api/v1/comments/admin/{id}/restore` — restore a rejected/spam/archived
 * comment back to pending review (ADR-0041, ported from awcms-micro Issue #271). High-risk, ABAC-guarded
 * (moderation.restore), Idempotency-Key'd, audited.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const GUARD = {
  moduleKey: COMMENTS_MODULE_KEY,
  activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
  action: "restore" as const
};

type Prepared = { commentId: string; body: unknown };

export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: GUARD,
  // Read before the transaction opens, so a slow client holds no connection.
  // The factory holds a refusal until after the permission answer.
  prepare: async ({ request, params }) => {
    const commentId = params.id;
    if (!commentId)
      return fail(400, "VALIDATION_ERROR", "Comment id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { commentId, body: bodyRead.value };
  },
  handler: async ({ tx, tenantId, auth, prepared, request, locals }) => {
    const { commentId, body } = prepared;
    const idempotencyKey = request.headers.get("idempotency-key");
    const note =
      isRecord(body) && typeof body.note === "string"
        ? body.note.slice(0, 2000)
        : null;
    const correlationId = locals.correlationId;
    const requestHash = computeRequestHash({ commentId, action: "restore" });

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    const fieldProblem = textFieldProblem(body, [], ["note"]);
    if (fieldProblem) return fail(400, "VALIDATION_ERROR", fieldProblem);

    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      "comments_restore",
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existing.responseBody, {
        status: existing.responseStatus
      });
    }

    const result = await moderateComment(
      tx,
      tenantId,
      commentId,
      "restore",
      {
        reasonCode: null,
        actorUserId: auth.context.tenantUserId,
        note,
        correlationId
      },
      async (auditTx, detail) => {
        await recordAuditEvent(auditTx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: COMMENTS_MODULE_KEY,
          action: "comments.moderation.restore",
          resourceType: "comments_comment",
          resourceId: detail.commentId,
          severity: "info",
          message: "Comment restored to pending by moderator.",
          attributes: {
            fromStatus: detail.fromStatus,
            toStatus: detail.toStatus
          },
          correlationId
        });
      }
    );

    recordCounter("comments_moderation_actions_total", {
      action: "restore",
      result: result.ok ? "applied" : result.reason
    });

    if (!result.ok) {
      if (result.reason === "not_found")
        return fail(404, "NOT_FOUND", "Comment not found.");
      return fail(
        409,
        "ILLEGAL_TRANSITION",
        "This comment cannot be restored from its current status."
      );
    }

    const successResponse = ok({ commentId, status: result.toStatus });
    const successBody = await successResponse.clone().json();
    await saveIdempotencyRecord(
      tx,
      tenantId,
      "comments_restore",
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );
    return successResponse;
  }
});
