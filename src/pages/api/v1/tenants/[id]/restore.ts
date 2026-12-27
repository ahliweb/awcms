/**
 * `POST /api/v1/tenants/{id}/restore` — Issue #429, ADR-0073.
 *
 * Lifts a suspension and resumes service. Platform-scoped for the same reason
 * `suspend` is: it changes ANOTHER party's state.
 *
 * Guarded on `restore`, not on `disable`. Those are two decisions, and an
 * incident is exactly when you want someone who can bring a customer back
 * WITHOUT being able to cut one off — the same split `machine_credentials`
 * already draws between `create` and `revoke`.
 *
 * A tenant whose service has ENDED (Issue #1698) needs `retire` as well:
 * restoring it removes the date its retention period counts from, which is the
 * decision `retire` guards.
 *
 * There is no `platform_blocked` branch here: restoring the platform tenant is
 * harmless and, if it somehow got suspended, is precisely the repair you want
 * to be possible.
 */
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { resolveClientIp } from "../../../../../lib/security/rate-limit";
import { authorizeInTransaction } from "../../../../../modules/identity-access/application/access-guard";
import { restoreTenant } from "../../../../../modules/tenant-admin/application/tenant-lifecycle";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TENANT_ADMIN_MODULE_KEY = "tenant_admin";
const TENANT_LIFECYCLE_ACTIVITY_CODE = "tenant_lifecycle";
const MAX_REASON_LENGTH = 500;

type Prepared = { reason: string | null };

export const POST = defineTenantRoute<Prepared>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<{ reason?: unknown }>(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    const reason = bodyRead.value?.reason;

    if (reason !== undefined && reason !== null && typeof reason !== "string") {
      return fail(400, "VALIDATION_ERROR", "reason must be a string.");
    }

    const trimmed = typeof reason === "string" ? reason.trim() : "";

    if (trimmed.length > MAX_REASON_LENGTH) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `reason must be at most ${MAX_REASON_LENGTH} characters.`
      );
    }

    return { reason: trimmed.length > 0 ? trimmed : null };
  },
  authorize: {
    moduleKey: TENANT_ADMIN_MODULE_KEY,
    activityCode: TENANT_LIFECYCLE_ACTIVITY_CODE,
    action: "restore"
  },
  handler: async ({
    tx,
    auth,
    prepared,
    params,
    tenantId,
    tokenHash,
    request,
    clientAddress,
    locals
  }) => {
    const targetTenantId = params.id;

    if (!targetTenantId || !UUID_PATTERN.test(targetTenantId)) {
      return fail(400, "VALIDATION_ERROR", "Tenant id must be a UUID.");
    }

    const result = await restoreTenant(
      tx,
      targetTenantId,
      prepared.reason,
      {
        tenantUserId: auth.context.tenantUserId,
        tenantId,
        correlationId: locals.correlationId as string | undefined
      },
      async () => {
        const retire = await authorizeInTransaction(
          tx,
          tenantId,
          tokenHash,
          new Date(),
          {
            moduleKey: TENANT_ADMIN_MODULE_KEY,
            activityCode: TENANT_LIFECYCLE_ACTIVITY_CODE,
            action: "retire"
          },
          { clientIp: resolveClientIp(request, clientAddress) }
        );

        return retire.allowed;
      }
    );

    if (result.outcome === "not_found") {
      return fail(404, "NOT_FOUND", "Tenant not found.");
    }

    if (result.outcome === "end_authority_required") {
      return fail(
        403,
        "SERVICE_END_AUTHORITY_REQUIRED",
        "This tenant's service has ended. Restoring it also needs tenant_admin.tenant_lifecycle.retire."
      );
    }

    return ok({
      tenantId: targetTenantId,
      status: result.outcome === "changed" ? result.toStatus : result.status,
      changed: result.outcome === "changed"
    });
  }
});
