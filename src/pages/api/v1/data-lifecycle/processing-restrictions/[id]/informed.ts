import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  isUuid,
  readStep,
  refuseSupportSession,
  runRestrictionStep,
  type PreparedStep
} from "../../../../../../modules/data-lifecycle/application/processing-restriction-route-support";
import { recordInformed } from "../../../../../../modules/data-lifecycle/application/processing-restriction-service";
import {
  validateInformed,
  type InformedInput
} from "../../../../../../modules/data-lifecycle/domain/processing-restriction";
import { PROCESSING_RESTRICTION_GUARDS } from "../../../../../../modules/data-lifecycle/domain/processing-restriction-permissions";

/**
 * `POST /api/v1/data-lifecycle/processing-restrictions/{id}/informed` (Issue
 * #2403, ADR-0203): records when the person was told about the decision. It sends
 * nothing.
 */
export const POST = defineTenantRoute<PreparedStep<InformedInput>>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request, now }) =>
    readStep(request, (body) => validateInformed(body, now)),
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
      "data_lifecycle_processing_restriction_informed",
      { idempotencyKey, payload: { id, ...input } },
      200,
      () =>
        recordInformed(
          tx,
          tenantId,
          { tenantUserId, correlationId: locals.correlationId },
          id,
          input
        )
    );
  }
});
