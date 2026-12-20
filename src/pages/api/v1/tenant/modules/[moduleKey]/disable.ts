import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { disableTenantModule } from "../../../../../../modules/module-management/application/tenant-module-lifecycle";

const DISABLE_GUARD = {
  moduleKey: "module_management",
  activityCode: "tenant_modules",
  action: "disable" as const
};

type DisablePrepared = { reasonRaw: unknown };

/**
 * `POST /api/v1/tenant/modules/{moduleKey}/disable` — `reason` required (a
 * meaningful operational action, not scratch state). Never deletes tenant
 * data: only writes `awcms_tenant_modules`. Rejected if the module is
 * core/system, already disabled, or another still-enabled module depends on
 * it.
 *
 * ADR-0193 step 4: default `write` class. A machine credential cannot disable
 * a module (outside the ADR-0092 write ceiling), as before.
 */
export const POST = defineTenantRoute<DisablePrepared>({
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
  authorize: DISABLE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const moduleKey = params.moduleKey;
    const { reasonRaw } = prepared;
    const correlationId = locals.correlationId;

    if (!moduleKey) {
      return fail(400, "VALIDATION_ERROR", "Module key is required.");
    }

    if (typeof reasonRaw !== "string" || reasonRaw.trim().length === 0) {
      return fail(400, "VALIDATION_ERROR", "reason is required.");
    }

    const reason = reasonRaw.trim();

    const result = await disableTenantModule(
      tx,
      tenantId,
      moduleKey,
      auth.context.tenantUserId,
      reason
    );

    if (result.outcome === "rejected") {
      const status = result.validation.code === "MODULE_NOT_FOUND" ? 404 : 409;
      return fail(status, result.validation.code, result.validation.message);
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "module_management",
      action: "tenant_module_disabled",
      resourceType: "tenant_module",
      resourceId: moduleKey,
      severity: "warning",
      message: `Module disabled for tenant: ${moduleKey}.`,
      attributes: { reason },
      correlationId
    });

    return ok({ moduleKey, tenantEnabled: false });
  }
});
