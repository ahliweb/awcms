import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  createAuthProvider,
  listAuthProviders
} from "../../../../../modules/identity-access/application/auth-provider-directory";
import { validateCreateAuthProviderInput } from "../../../../../modules/identity-access/domain/tenant-sso-policy";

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

const CREATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "sso_providers",
  action: "create" as const
};

/**
 * `GET /api/v1/auth/sso-providers` (Issue #185) — admin CRUD, ABAC-protected
 * (`identity_access.sso_providers.read`, sql/026). Deliberately NOT gated by
 * `isSsoEnabled()` — an admin may configure a provider ahead of flipping the
 * deployment-level flag. No network/provider call happens here — pure CRUD.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) =>
    ok({ providers: await listAuthProviders(tx, tenantId) })
});

type CreatePrepared = {
  validation: ReturnType<typeof validateCreateAuthProviderInput>;
};

/**
 * `POST /api/v1/auth/sso-providers` (Issue #185) — creates a tenant OIDC SSO provider. High-risk admin action: audited. A duplicate providerKey — whether a sequential retry or two concurrent creates racing past the pre-read — is caught inside `createAuthProvider` by the `(tenant_id, provider_key) WHERE deleted_at IS NULL` partial unique index (23505 → `duplicate_key`) and reported as `409 SSO_PROVIDER_KEY_CONFLICT`, never a 500.
 *
 * ADR-0193 step 4: a `sensitive_write` on `defineTenantRoute` (it stores a
 * client secret), so the default per-principal limit applies with the strict
 * class budget. Input validation is held until after the permission check, as
 * before.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateCreateAuthProviderInput(bodyRead.value) };
  },
  authorize: CREATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    if (auth.context.viaMachineCredential) {
      return fail(403, "ACCESS_DENIED", MACHINE_WRITE_REFUSAL);
    }

    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "SSO provider input is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const result = await createAuthProvider(
      tx,
      tenantId,
      auth.context.tenantUserId,
      input
    );

    if (result.outcome === "duplicate_key") {
      return fail(
        409,
        "SSO_PROVIDER_KEY_CONFLICT",
        `A provider already exists for providerKey "${input.providerKey}".`
      );
    }

    if (result.outcome === "limit_exceeded") {
      return fail(
        409,
        "SSO_PROVIDER_LIMIT_EXCEEDED",
        `This tenant already has the maximum of ${result.limit} configured SSO providers.`
      );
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
      action: "sso_provider_created",
      resourceType: "auth_provider",
      resourceId: result.provider.id,
      severity: "warning",
      message: `Tenant OIDC SSO provider created: ${result.provider.providerKey}.`,
      correlationId
    });

    return ok(result.provider);
  }
});
