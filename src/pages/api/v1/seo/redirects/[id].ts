import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { assertUuid } from "../../../../../lib/database/tenant-context";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  getRedirectById,
  softDeleteRedirect,
  updateRedirect
} from "../../../../../modules/seo-distribution/application/redirect-directory";
import { checkRedirectSafety } from "../../../../../modules/seo-distribution/application/redirect-safety";
import { resolveTenantAllowedHosts } from "../../../../../modules/seo-distribution/application/tenant-allowed-hosts";
import { validateRedirectUpdate } from "../../../../../modules/seo-distribution/domain/redirect-rule";
import {
  SEO_MODULE_KEY,
  SEO_REDIRECT_ACTIVITY_CODE
} from "../../../../../modules/seo-distribution/domain/seo-permissions";

/**
 * `/api/v1/seo/redirects/{id}` (ADR-0039) — read (GET), update mutable fields
 * (PUT; source path is immutable), and soft-delete (DELETE, reason required).
 * ABAC-gated (`redirect.read` / `redirect.update` / `redirect.delete`),
 * tenant-scoped, audited on write. Every update re-validates the target through
 * the frozen open-redirect guard + the conflict/loop/chain safety gate.
 */

const READ_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_REDIRECT_ACTIVITY_CODE,
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_REDIRECT_ACTIVITY_CODE,
  action: "update" as const
};
const DELETE_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_REDIRECT_ACTIVITY_CODE,
  action: "delete" as const
};

type UpdatePrepared = { id: string; bodyValue: unknown };
type DeletePrepared = { id: string; reason: string };

function resolveId(params: Record<string, string | undefined>): string | null {
  const id = params.id;
  if (!id) return null;
  try {
    assertUuid(id);
    return id;
  } catch {
    return null;
  }
}

export const GET = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ params }) => {
    const id = resolveId(params);
    if (!id) return fail(400, "VALIDATION_ERROR", "Redirect id is invalid.");

    return { id };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const { id } = prepared;
    const redirect = await getRedirectById(tx, tenantId, id);
    if (!redirect)
      return fail(404, "RESOURCE_NOT_FOUND", "Redirect rule not found.");

    return ok(redirect);
  }
});

export const PUT = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: UPDATE_GUARD,
  prepare: async ({ request, params }) => {
    const id = resolveId(params);
    if (!id) return fail(400, "VALIDATION_ERROR", "Redirect id is invalid.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { id, bodyValue: bodyRead.value };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals, now }) => {
    const { id, bodyValue } = prepared;
    const correlationId = locals.correlationId;

    const existing = await getRedirectById(tx, tenantId, id);
    if (!existing)
      return fail(404, "RESOURCE_NOT_FOUND", "Redirect rule not found.");

    const allowedHosts = await resolveTenantAllowedHosts(tx, tenantId);
    const validation = validateRedirectUpdate(
      bodyValue,
      existing.normalizedSourcePath,
      { allowedHosts }
    );
    if (!validation.ok) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Redirect rule is invalid.",
        {},
        validation.errors
      );
    }

    const safety = await checkRedirectSafety(
      tx,
      tenantId,
      {
        sourcePath: existing.sourcePath,
        normalizedSourcePath: existing.normalizedSourcePath,
        origin: existing.origin,
        ...validation.value
      },
      now,
      { allowedHosts, excludeId: id }
    );
    if (!safety.ok) {
      return fail(
        409,
        safety.code,
        safety.message,
        {},
        safety.conflict ? { conflict: safety.conflict } : undefined
      );
    }

    const updated = await updateRedirect(
      tx,
      tenantId,
      auth.context.tenantUserId,
      id,
      validation.value
    );
    if (!updated)
      return fail(404, "RESOURCE_NOT_FOUND", "Redirect rule not found.");

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: SEO_MODULE_KEY,
      action: "seo_distribution.redirect.updated",
      resourceType: "seo_redirect",
      resourceId: id,
      severity: "info",
      message: `Redirect rule updated: ${updated.normalizedSourcePath} -> ${updated.target} (${updated.statusCode}).`,
      attributes: {
        targetType: updated.targetType,
        statusCode: updated.statusCode,
        state: updated.state
      },
      correlationId
    });

    return ok(updated);
  }
});

export const DELETE = defineTenantRoute<DeletePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: DELETE_GUARD,
  prepare: async ({ request, params }) => {
    const id = resolveId(params);
    if (!id) return fail(400, "VALIDATION_ERROR", "Redirect id is invalid.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    const body = (bodyRead.value ?? {}) as Record<string, unknown>;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    return { id, reason };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { id, reason } = prepared;
    const correlationId = locals.correlationId;

    if (reason.length === 0) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "A non-empty delete reason is required."
      );
    }

    // Before the write: a returned 400 does not roll the transaction back.
    if (reason.length > 500) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Delete reason must be at most 500 characters."
      );
    }

    const deleted = await softDeleteRedirect(
      tx,
      tenantId,
      auth.context.tenantUserId,
      id,
      reason
    );
    if (!deleted)
      return fail(404, "RESOURCE_NOT_FOUND", "Redirect rule not found.");

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: SEO_MODULE_KEY,
      action: "seo_distribution.redirect.deleted",
      resourceType: "seo_redirect",
      resourceId: id,
      severity: "info",
      message: `Redirect rule soft-deleted: ${deleted.normalizedSourcePath}.`,
      attributes: { reason },
      correlationId
    });

    return ok(deleted);
  }
});
