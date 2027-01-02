import { textFieldProblem } from "../../../../modules/_shared/body-fields";

import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  deleteFormDraft,
  fetchActiveFormDraft,
  updateFormDraft
} from "../../../../modules/form-drafts/application/form-draft-directory";
import { validateUpdateFormDraftInput } from "../../../../modules/form-drafts/domain/form-draft-validation";

const READ_GUARD = {
  moduleKey: "form_drafts",
  activityCode: "draft",
  action: "read" as const
};

const UPDATE_GUARD = {
  moduleKey: "form_drafts",
  activityCode: "draft",
  action: "update" as const
};

const DELETE_GUARD = {
  moduleKey: "form_drafts",
  activityCode: "draft",
  action: "delete" as const
};

/** `GET /api/v1/form-drafts/{id}` — read one draft (resume-on-load). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  prepare: ({ params }) => {
    const draftId = params.id;
    if (!draftId)
      return fail(400, "VALIDATION_ERROR", "Form draft id is required.");

    return { draftId };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared }) => {
    const { draftId } = prepared;

    const draft = await fetchActiveFormDraft(tx, tenantId, draftId);

    if (!draft) {
      return fail(404, "RESOURCE_NOT_FOUND", "Form draft not found.");
    }

    return ok(draft);
  }
});

/**
 * `PATCH /api/v1/form-drafts/{id}` — update `currentStep`/`payload`/
 * `expiresAt`. Only a draft still in `status = 'draft'` is editable; a
 * submitted/abandoned/expired draft returns `404` (it's history now, not a
 * live resource this endpoint mutates). Naturally idempotent — retrying the
 * same PATCH body produces the same end state, so no `Idempotency-Key`.
 */
export const PATCH = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const draftId = params.id;
    if (!draftId)
      return fail(400, "VALIDATION_ERROR", "Form draft id is required.");

    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      draftId,
      validation: validateUpdateFormDraftInput(bodyRead.value)
    };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared }) => {
    const { draftId, validation } = prepared;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Form draft update is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const draft = await updateFormDraft(
      tx,
      tenantId,
      auth.context.tenantUserId,
      draftId,
      input
    );

    if (!draft) {
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Form draft not found or no longer editable."
      );
    }

    return ok(draft);
  }
});

/**
 * `DELETE /api/v1/form-drafts/{id}` — soft-delete ("abandon") a draft.
 * `reason` is optional (unlike `DELETE /api/v1/profiles/{id}`, which
 * requires one) — a draft is low-stakes scratch state a user discards
 * routinely, not a business record where the reason matters for audit; a
 * default is recorded instead of forcing every caller to supply one.
 * Idempotent — repeating the call on an already-deleted draft is a
 * `404`, not an error, and never double-writes `deleted_at`.
 */
export const DELETE = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const draftId = params.id;
    if (!draftId)
      return fail(400, "VALIDATION_ERROR", "Form draft id is required.");

    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = bodyRead.value;
    const reasonRaw = (body as { reason?: unknown } | null)?.reason;
    const reason =
      typeof reasonRaw === "string" && reasonRaw.trim().length > 0
        ? reasonRaw.trim()
        : "Abandoned by user.";

    return { draftId, body, reason };
  },
  authorize: DELETE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared }) => {
    const { draftId, body, reason } = prepared;

    const problem = textFieldProblem(body, [], ["reason"]);
    if (problem) return fail(400, "VALIDATION_ERROR", problem);

    const deleted = await deleteFormDraft(
      tx,
      tenantId,
      auth.context.tenantUserId,
      draftId,
      reason
    );

    if (!deleted) {
      return fail(404, "RESOURCE_NOT_FOUND", "Form draft not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "form_drafts",
      action: "delete",
      resourceType: "form_draft",
      resourceId: draftId,
      severity: "info",
      message: "Form draft deleted.",
      attributes: { reason }
    });

    return ok({ id: draftId, deleted: true });
  }
});
