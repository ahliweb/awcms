import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { submitFormDraft } from "../../../../../modules/form-drafts/application/form-draft-directory";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";

const SUBMIT_GUARD = {
  moduleKey: "form_drafts",
  activityCode: "draft",
  action: "update" as const
};

const IDEMPOTENCY_SCOPE = "form_draft_submit";

/**
 * `POST /api/v1/form-drafts/{id}/submit` (ported from awcms Issue #484) — transitions a draft
 * from `status = 'draft'` to `'submitted'`. Reuses the `update` ABAC action
 * (submitting is a state transition on an existing draft, not a distinct
 * permission — same reasoning `workflow.approval.approve` uses for both
 * approve/reject).
 *
 * High-risk mutation: requires `Idempotency-Key`, same replay/conflict shape
 * as `workflows/tasks/{id}/decisions.ts` — a network retry after the
 * transition already committed must return the original response, not a
 * second submission or a confusing error.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request, params }) => {
    const draftId = params.id;
    if (!draftId)
      return fail(400, "VALIDATION_ERROR", "Form draft id is required.");

    const idempotencyKey = request.headers.get("idempotency-key");

    const requestHash = computeRequestHash({ draftId });

    return { draftId, idempotencyKey, requestHash };
  },
  authorize: SUBMIT_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { draftId, idempotencyKey, requestHash } = prepared;
    const correlationId = locals.correlationId;

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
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

    const draft = await submitFormDraft(
      tx,
      tenantId,
      auth.context.tenantUserId,
      draftId
    );

    if (!draft) {
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Form draft not found, already submitted, or no longer editable."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "form_drafts",
      action: "submit",
      resourceType: "form_draft",
      resourceId: draftId,
      severity: "warning",
      message: `Form draft submitted for ${draft.moduleKey}/${draft.wizardKey}.`,
      attributes: { moduleKey: draft.moduleKey, wizardKey: draft.wizardKey },
      correlationId
    });

    const successResponse = ok(draft);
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
