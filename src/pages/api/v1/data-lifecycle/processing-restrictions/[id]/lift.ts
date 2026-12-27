import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  isUuid,
  readStep,
  refuseSupportSession,
  runRestrictionStep,
  type PreparedStep
} from "../../../../../../modules/data-lifecycle/application/processing-restriction-route-support";
import { liftRestriction } from "../../../../../../modules/data-lifecycle/application/processing-restriction-service";
import {
  validateLiftRestriction,
  type LiftRestrictionInput
} from "../../../../../../modules/data-lifecycle/domain/processing-restriction";
import { PROCESSING_RESTRICTION_GUARDS } from "../../../../../../modules/data-lifecycle/domain/processing-restriction-permissions";

/**
 * `POST /api/v1/data-lifecycle/processing-restrictions/{id}/lift` (Issue #2403,
 * ADR-0203): ends a restriction. The system never ends one by itself. Lifting
 * one's own is left to another account that may do it.
 */
export const POST = defineTenantRoute<PreparedStep<LiftRestrictionInput>>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request }) => readStep(request, validateLiftRestriction),
  authorize: PROCESSING_RESTRICTION_GUARDS.release,
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const { id } = params;

    if (!isUuid(id)) return fail(400, "VALIDATION_ERROR", "id must be a UUID.");

    const refused = refuseSupportSession(auth);

    if (refused) return refused;

    const { tenantUserId } = auth.context;
    const { idempotencyKey, input } = prepared;

    return runRestrictionStep(
      tx,
      tenantId,
      tenantUserId,
      "data_lifecycle_processing_restriction_lift",
      { idempotencyKey, payload: { id, ...input } },
      200,
      () =>
        liftRestriction(
          tx,
          tenantId,
          { tenantUserId, correlationId: locals.correlationId },
          id,
          input
        )
    );
  }
});
