import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  fetchAuthProviderById,
  softDeleteAuthProvider,
  updateAuthProvider
} from "../../../../../modules/identity-access/application/auth-provider-directory";
import { validateUpdateAuthProviderInput } from "../../../../../modules/identity-access/domain/tenant-sso-policy";

/**
 * Main passed no `clientIp` to `authorizeInTransaction` here, so
 * `isMachineCredentialWriteRefused` refused EVERY machine credential on these
 * writes. The factory passes the client address, which would admit a
 * write-class credential inside its CIDR and let a leaked credential install an
 * attacker's identity provider, so the refusal is kept explicitly (ADR-0193
 * step 4, audit M-1). The same sentence the guard uses for a read-only
 * credential, so the answer does not change.
 */
const MACHINE_WRITE_REFUSAL =
  "Machine credentials may only perform read-only actions.";

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "sso_providers",
  action: "read" as const
};

const UPDATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "sso_providers",
  action: "update" as const
};

const DELETE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "sso_providers",
  action: "delete" as const
};

/** `GET /api/v1/auth/sso-providers/{id}` (Issue #185). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, params }) => {
    const providerId = params.id;

    if (!providerId) {
      return fail(400, "VALIDATION_ERROR", "Provider id is required.");
    }

    const provider = await fetchAuthProviderById(tx, tenantId, providerId);

    if (!provider) {
      return fail(404, "RESOURCE_NOT_FOUND", "SSO provider not found.");
    }

    return ok(provider);
  }
});

type UpdatePrepared = {
  validation: ReturnType<typeof validateUpdateAuthProviderInput>;
};

/**
 * `PATCH /api/v1/auth/sso-providers/{id}` (Issue #185) — partial update.
 * High-risk admin action: audited. ADR-0193 step 4: a `sensitive_write` on
 * `defineTenantRoute` (it can replace the client secret); input validation is
 * held until after the permission check.
 */
export const PATCH = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateUpdateAuthProviderInput(bodyRead.value) };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    if (auth.context.viaMachineCredential) {
      return fail(403, "ACCESS_DENIED", MACHINE_WRITE_REFUSAL);
    }

    const providerId = params.id;
    const correlationId = locals.correlationId;
    const { validation } = prepared;

    if (!providerId) {
      return fail(400, "VALIDATION_ERROR", "Provider id is required.");
    }

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "SSO provider update is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const result = await updateAuthProvider(
      tx,
      tenantId,
      auth.context.tenantUserId,
      providerId,
      input
    );

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "SSO provider not found.");
    }

    if (result.outcome === "misconfigured") {
      return fail(
        500,
        "SSO_MISCONFIGURED",
        "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY is not configured on this server."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "identity_access",
      action: "sso_provider_updated",
      resourceType: "auth_provider",
      resourceId: providerId,
      severity: "warning",
      message: `Tenant OIDC SSO provider updated: ${result.provider.providerKey}.`,
      correlationId
    });

    return ok(result.provider);
  }
});

/**
 * `DELETE /api/v1/auth/sso-providers/{id}` (Issue #185) — soft delete.
 * `reason` required. On `defineTenantRoute` since ADR-0193 step 4 (default
 * write rate limit; removing a provider is containment).
 */
export const DELETE = defineTenantRoute<{ reason: string }>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<{ reason?: unknown }>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = bodyRead.value;

    return {
      reason: typeof body?.reason === "string" ? body.reason.trim() : ""
    };
  },
  authorize: DELETE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    if (auth.context.viaMachineCredential) {
      return fail(403, "ACCESS_DENIED", MACHINE_WRITE_REFUSAL);
    }

    const providerId = params.id;
    const correlationId = locals.correlationId;
    const { reason } = prepared;

    if (!providerId) {
      return fail(400, "VALIDATION_ERROR", "Provider id is required.");
    }

    if (reason.length === 0) {
      return fail(400, "VALIDATION_ERROR", "reason is required.", {}, [
        { field: "reason", message: "reason is required." }
      ]);
    }

    const deleted = await softDeleteAuthProvider(
      tx,
      tenantId,
      auth.context.tenantUserId,
      providerId,
      reason
    );

    if (!deleted) {
      return fail(404, "RESOURCE_NOT_FOUND", "SSO provider not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "identity_access",
      action: "sso_provider_deleted",
      resourceType: "auth_provider",
      resourceId: providerId,
      severity: "warning",
      message: "Tenant OIDC SSO provider deleted.",
      attributes: { reason },
      correlationId
    });

    return ok({ id: providerId, deleted: true });
  }
});
