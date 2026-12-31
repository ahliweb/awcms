import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordCounter } from "../../../../../lib/observability/metrics-port";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import { textFieldProblem } from "../../../../../modules/_shared/body-fields";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { bulkModerateComments } from "../../../../../modules/comments/application/comment-moderation";
import {
  COMMENTS_MODERATION_ACTIVITY_CODE,
  COMMENTS_MODULE_KEY
} from "../../../../../modules/comments/domain/comments-permissions";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";

/**
 * `POST /api/v1/comments/admin/bulk-moderate` — apply one moderation decision to
 * many comments (ADR-0041, ported from awcms-micro Issue #271). Tenant-bounded, ABAC-guarded per action,
 * Idempotency-Key'd, and audited per applied item. Bounded to 100 ids per call.
 */
type Decision = "approve" | "reject" | "spam";
const MAX_IDS = 100;

type Prepared = {
  idempotencyKey: string;
  decision: Decision;
  reasonCode: string | null;
  uniqueIds: string[];
};

// ABAC: approve needs moderation.approve; reject/spam need moderation.reject.
function guardFor(decision: Decision) {
  return {
    moduleKey: COMMENTS_MODULE_KEY,
    activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
    action: (decision === "approve" ? "approve" : "reject") as
      "approve" | "reject"
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  // Every input refusal answers before authorization, as before: the guard is a
  // function of the body, so there is no guard to evaluate without it.
  prepare: async ({ request }) => {
    const idempotencyKey = request.headers.get("idempotency-key");
    if (!idempotencyKey)
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);
    const body = bodyRead.value;
    const decision =
      isRecord(body) &&
      (body.decision === "approve" ||
        body.decision === "reject" ||
        body.decision === "spam")
        ? (body.decision as Decision)
        : null;
    if (!decision)
      return fail(
        400,
        "VALIDATION_ERROR",
        "`decision` must be approve|reject|spam."
      );

    const ids =
      isRecord(body) && Array.isArray(body.commentIds)
        ? body.commentIds.filter((v): v is string => typeof v === "string")
        : [];
    if (ids.length === 0)
      return fail(
        400,
        "VALIDATION_ERROR",
        "`commentIds` must be a non-empty array."
      );
    if (ids.length > MAX_IDS)
      return fail(
        400,
        "VALIDATION_ERROR",
        `At most ${MAX_IDS} comments per call.`
      );

    const fieldProblem = textFieldProblem(body, [], ["reasonCode"]);
    if (fieldProblem) return fail(400, "VALIDATION_ERROR", fieldProblem);

    const reasonCode =
      isRecord(body) && typeof body.reasonCode === "string"
        ? body.reasonCode.slice(0, 64)
        : null;
    if ((decision === "reject" || decision === "spam") && !reasonCode) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "A `reasonCode` is required to reject or mark spam."
      );
    }

    return {
      idempotencyKey,
      decision,
      reasonCode,
      uniqueIds: [...new Set(ids)]
    };
  },
  authorize: ({ prepared }) => guardFor(prepared.decision),
  // A machine credential with a refused body is still decided and recorded.
  authorizeUnprepared: guardFor("reject"),
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { idempotencyKey, decision, reasonCode, uniqueIds } = prepared;
    const correlationId = locals.correlationId;
    const requestHash = computeRequestHash({
      decision,
      reasonCode,
      ids: uniqueIds
    });

    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      "comments_bulk_moderate",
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

    const result = await bulkModerateComments(
      tx,
      tenantId,
      uniqueIds,
      decision,
      {
        reasonCode,
        actorUserId: auth.context.tenantUserId,
        note: null,
        correlationId
      },
      async (auditTx, detail) => {
        await recordAuditEvent(auditTx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: COMMENTS_MODULE_KEY,
          action: `comments.moderation.${decision}`,
          resourceType: "comments_comment",
          resourceId: detail.commentId,
          severity: "info",
          message: `Comment ${decision} by moderator (bulk).`,
          attributes: {
            fromStatus: detail.fromStatus,
            toStatus: detail.toStatus,
            reasonCode: detail.reasonCode,
            bulk: true
          },
          correlationId
        });
      }
    );

    for (let i = 0; i < result.applied.length; i += 1) {
      recordCounter("comments_moderation_actions_total", {
        action: decision,
        result: "applied"
      });
    }
    // Skipped items are counted too — a bulk action that silently drops half its
    // targets should be visible in the same counter as the successes, not only
    // in the response body the caller may never look at.
    for (const skip of result.skipped) {
      recordCounter("comments_moderation_actions_total", {
        action: decision,
        result: skip.reason
      });
    }

    const successResponse = ok({
      applied: result.applied,
      appliedCount: result.applied.length,
      skipped: result.skipped
    });
    const successBody = await successResponse.clone().json();
    await saveIdempotencyRecord(
      tx,
      tenantId,
      "comments_bulk_moderate",
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );
    return successResponse;
  }
});
