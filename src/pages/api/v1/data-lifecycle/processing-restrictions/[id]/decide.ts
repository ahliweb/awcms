import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  isUuid,
  readStep,
  refuseSupportSession,
  runRestrictionStep,
  type PreparedStep
} from "../../../../../../modules/data-lifecycle/application/processing-restriction-route-support";
import { decideRestriction } from "../../../../../../modules/data-lifecycle/application/processing-restriction-service";
import {
  validateDecideRestriction,
  type DecideRestrictionInput
} from "../../../../../../modules/data-lifecycle/domain/processing-restriction";
import { PROCESSING_RESTRICTION_GUARDS } from "../../../../../../modules/data-lifecycle/domain/processing-restriction-permissions";

/**
 * `POST /api/v1/data-lifecycle/processing-restrictions/{id}/decide` (Issue #2403,
 * ADR-0203): apply, refuse or close a request.
 *
 * Applying waits for work under way with the data of this person, and answers
 * 503 when that takes too long. Refusing and closing one's own request is left to
 * another account that may do it.
 */
export const POST = defineTenantRoute<PreparedStep<DecideRestrictionInput>>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request }) => readStep(request, validateDecideRestriction),
  authorize: PROCESSING_RESTRICTION_GUARDS.approve,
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
      "data_lifecycle_processing_restriction_decide",
      { idempotencyKey, payload: { id, ...input } },
      200,
      () =>
        decideRestriction(
          tx,
          tenantId,
          { tenantUserId, correlationId: locals.correlationId },
          id,
          input
        )
    );
  }
});
