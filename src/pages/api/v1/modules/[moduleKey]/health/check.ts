import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { runModuleHealthCheck } from "../../../../../../modules/module-management/application/health-registry";

const CHECK_GUARD = {
  moduleKey: "module_management",
  activityCode: "health",
  action: "check" as const
};

/**
 * `POST /api/v1/modules/{moduleKey}/health/check` — the explicit, on-demand
 * variant: same generic signals as `GET .../health`, plus any live, bounded,
 * network-calling provider health check where one exists. Deliberately a
 * separate action/permission from the passive `GET`, per the "provider checks
 * are explicit" rule — never invoked automatically from a business
 * transaction path.
 *
 * ADR-0193 step 4: a `costly_write` (it can call a provider over the network),
 * so it carries the strict class budget and fails closed when the shared
 * limiter is down. The `check` action is outside the ADR-0092 write ceiling,
 * so a machine credential is refused as before.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  rateLimit: { class: "costly_write" },
  authorize: CHECK_GUARD,
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const moduleKey = params.moduleKey;
    const correlationId = locals.correlationId;

    if (!moduleKey) {
      return fail(400, "VALIDATION_ERROR", "Module key is required.");
    }

    const report = await runModuleHealthCheck(
      tx,
      tenantId,
      moduleKey,
      correlationId
    );

    if (!report) {
      return fail(404, "RESOURCE_NOT_FOUND", "Module not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "module_management",
      action: "health_checked",
      resourceType: "module_health",
      resourceId: moduleKey,
      severity: report.status === "failed" ? "critical" : "info",
      message: `Module health check triggered for ${moduleKey}: ${report.status}.`,
      attributes: { status: report.status },
      correlationId
    });

    return ok(report);
  }
});
