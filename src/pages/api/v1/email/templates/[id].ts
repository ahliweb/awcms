import { fail, ok } from "../../../../../modules/_shared/api-response";
import { refuseMachineCredential } from "../../../../../modules/_shared/machine-credential-refusal";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  fetchActiveEmailTemplate,
  softDeleteEmailTemplate,
  updateEmailTemplate
} from "../../../../../modules/email/application/email-template-directory";
import { validateUpdateEmailTemplateInput } from "../../../../../modules/email/domain/email-template-validation";

const READ_GUARD = {
  moduleKey: "email",
  activityCode: "template",
  action: "read" as const
};

const UPDATE_GUARD = {
  moduleKey: "email",
  activityCode: "template",
  action: "update" as const
};

const DELETE_GUARD = {
  moduleKey: "email",
  activityCode: "template",
  action: "delete" as const
};

/** `GET /api/v1/email/templates/{id}` — read one template (full locale map, for admin editing). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, params }) => {
    const templateId = params.id;

    if (!templateId) {
      return fail(400, "VALIDATION_ERROR", "Template id is required.");
    }

    const template = await fetchActiveEmailTemplate(tx, tenantId, templateId);

    if (!template) {
      return fail(404, "RESOURCE_NOT_FOUND", "Email template not found.");
    }

    return ok(template);
  }
});

type UpdatePrepared = {
  validation: ReturnType<typeof validateUpdateEmailTemplateInput>;
};

/**
 * `PATCH /api/v1/email/templates/{id}` — partial update. Idempotent by construction (same body → same end state), no `Idempotency-Key` needed.
 *
 * ADR-0193 step 4: default `write` class. A machine credential is refused
 * explicitly (main passed no client address, so every write-class credential
 * was refused; the factory passes it).
 */
export const PATCH = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request, "large");

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateUpdateEmailTemplateInput(bodyRead.value) };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const refused = refuseMachineCredential(auth);

    if (refused) return refused;

    const templateId = params.id;
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!templateId) {
      return fail(400, "VALIDATION_ERROR", "Template id is required.");
    }

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Email template update is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const template = await updateEmailTemplate(
      tx,
      tenantId,
      auth.context.tenantUserId,
      templateId,
      input
    );

    if (!template) {
      return fail(404, "RESOURCE_NOT_FOUND", "Email template not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "email",
      action: "update",
      resourceType: "email_template",
      resourceId: templateId,
      severity: "info",
      message: `Email template updated: ${template.templateKey}.`,
      correlationId
    });

    return ok(template);
  }
});

type DeletePrepared = { reasonRaw: unknown };

/**
 * `DELETE /api/v1/email/templates/{id}` — soft-delete. `reason` required (master/config data, same precedent as `DELETE /api/v1/profiles/{id}` — not scratch state like form-drafts).
 *
 * ADR-0193 step 4: default `write` class. A machine credential cannot delete
 * (the `delete` action is outside the ADR-0092 write ceiling), as before.
 */
export const DELETE = defineTenantRoute<DeletePrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      reasonRaw: (bodyRead.value as { reason?: unknown } | null)?.reason
    };
  },
  authorize: DELETE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const templateId = params.id;
    const { reasonRaw } = prepared;
    const correlationId = locals.correlationId;

    if (!templateId) {
      return fail(400, "VALIDATION_ERROR", "Template id is required.");
    }

    if (typeof reasonRaw !== "string" || reasonRaw.trim().length === 0) {
      return fail(400, "VALIDATION_ERROR", "reason is required.");
    }

    const reason = reasonRaw.trim();

    const deleted = await softDeleteEmailTemplate(
      tx,
      tenantId,
      auth.context.tenantUserId,
      templateId,
      reason
    );

    if (!deleted) {
      return fail(404, "RESOURCE_NOT_FOUND", "Email template not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "email",
      action: "delete",
      resourceType: "email_template",
      resourceId: templateId,
      severity: "warning",
      message: "Email template deleted.",
      attributes: { reason },
      correlationId
    });

    return ok({ id: templateId, deleted: true });
  }
});
