import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { findProjectionDescriptor } from "../../../../../../modules/reporting/application/projection-directory";
import { isProjectionPermitted } from "../../../../../../modules/reporting/domain/projection-permission-filter";
import { reconcileProjection } from "../../../../../../modules/reporting/application/projection-reconciliation";

/**
 * `POST /api/v1/reports/projections/{key}/reconcile` (Issue #753) —
 * on-demand comparison of a projection's current metric values against a
 * freshly computed control total from its own source table(s). No
 * `Idempotency-Key` required — this endpoint mutates no business state
 * (it only APPENDS a reconciliation snapshot row; re-running is always
 * safe and simply produces a fresh comparison), same "zero mutation, safe
 * to retry" posture `data_lifecycle`'s `POST /dry-run` endpoint already
 * documents. On `defineTenantRoute` since ADR-0193 step 4 (default write
 * rate limit).
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  authorize: {
    moduleKey: "reporting",
    activityCode: "projections",
    action: "analyze"
  },
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const key = params.key;
    const correlationId = locals.correlationId;

    if (!key) {
      return fail(400, "VALIDATION_ERROR", "Projection key is required.");
    }

    const descriptor = findProjectionDescriptor(key);
    if (!descriptor || descriptor.scope !== "tenant") {
      return fail(
        404,
        "NOT_FOUND",
        `No registered projection with key "${key}".`
      );
    }

    // `ProjectionDescriptor.requiredPermission` gates reading this
    // projection's snapshot/freshness/RECONCILIATION (see that field's
    // own doc comment, `_shared/module-contract.ts`) — the coarse
    // `reporting.projections.analyze` check above is necessary but not
    // sufficient; a caller must ALSO hold this specific descriptor's own
    // permission (reviewer finding, PR #781 — same fix as the two GET
    // routes).
    if (!isProjectionPermitted(descriptor, auth.grantedPermissionKeys)) {
      return fail(
        403,
        "ACCESS_DENIED",
        `Missing the required permission to reconcile projection "${key}".`
      );
    }

    const result = await reconcileProjection(
      tx,
      tenantId,
      descriptor,
      auth.context.tenantUserId,
      correlationId
    );

    return ok({ reconciliation: result });
  }
});
