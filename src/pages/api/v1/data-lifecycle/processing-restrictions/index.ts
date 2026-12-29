import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";
import {
  isUuid,
  readStep,
  runRestrictionStep,
  type PreparedStep
} from "../../../../../modules/data-lifecycle/application/processing-restriction-route-support";
import {
  listRestrictions,
  recordRestriction
} from "../../../../../modules/data-lifecycle/application/processing-restriction-service";
import { PROCESSING_COVERAGE } from "../../../../../modules/data-lifecycle/domain/processing-coverage";
import {
  RESTRICTION_STATUSES,
  validateRecordRestriction,
  type RecordRestrictionInput,
  type RestrictionStatus
} from "../../../../../modules/data-lifecycle/domain/processing-restriction";
import { PROCESSING_RESTRICTION_GUARDS } from "../../../../../modules/data-lifecycle/domain/processing-restriction-permissions";

/**
 * `GET /api/v1/data-lifecycle/processing-restrictions` (Issue #2403, ADR-0203):
 * the requests to restrict processing, what is overdue first, and the list of
 * what stops by itself and what does not.
 */
export const GET = defineTenantRoute<{
  status: RestrictionStatus | null;
  profileId: string | null;
}>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const unknown = [...url.searchParams.keys()].find(
      (name) => name !== "status" && name !== "profileId"
    );

    if (unknown !== undefined) {
      return fail(400, "VALIDATION_ERROR", "Unknown query parameter.");
    }

    const status = url.searchParams.get("status");
    const profileId = url.searchParams.get("profileId");

    if (
      status !== null &&
      !(RESTRICTION_STATUSES as readonly string[]).includes(status)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `status must be one of ${RESTRICTION_STATUSES.join(", ")}.`
      );
    }
    if (profileId !== null && !isUuid(profileId)) {
      return fail(400, "VALIDATION_ERROR", "profileId must be a UUID.");
    }

    return { status: status as RestrictionStatus | null, profileId };
  },
  authorize: PROCESSING_RESTRICTION_GUARDS.read,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const listed = await listRestrictions(tx, tenantId, prepared);

    // The rows carry free text, so reading them is recorded.
    if (listed.restrictions.length > 0) {
      await recordSensitiveRead(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        permission: "data_lifecycle.processing_restriction.read",
        itemCount: listed.restrictions.length,
        resourceIds: listed.restrictions.map((row) => row.id),
        correlationId: locals.correlationId
      });
    }

    return ok({ ...listed, coverage: PROCESSING_COVERAGE });
  }
});

/**
 * `POST /api/v1/data-lifecycle/processing-restrictions`: records that a person
 * asked. It restricts nothing yet, but the deletion of their location verdicts
 * by age waits from now on.
 */
export const POST = defineTenantRoute<PreparedStep<RecordRestrictionInput>>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request, now }) =>
    readStep(request, (body) => validateRecordRestriction(body, now)),
  authorize: PROCESSING_RESTRICTION_GUARDS.create,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { tenantUserId } = auth.context;
    const { idempotencyKey, input } = prepared;

    return runRestrictionStep(
      tx,
      tenantId,
      tenantUserId,
      "data_lifecycle_processing_restriction_record",
      { idempotencyKey, payload: input },
      201,
      () =>
        recordRestriction(
          tx,
          tenantId,
          { tenantUserId, correlationId: locals.correlationId },
          input
        )
    );
  }
});
