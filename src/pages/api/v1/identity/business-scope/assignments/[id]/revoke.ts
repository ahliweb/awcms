import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../../modules/_shared/idempotency";
import { revokeBusinessScopeAssignment } from "../../../../../../../modules/identity-access/application/business-scope-assignment-service";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../../lib/security/request-body-limit";
import { malformedIdProblem } from "../../../../../../../modules/identity-access/domain/business-scope-id";

const IDEMPOTENCY_SCOPE = "identity_access_business_scope_assignment_revoke";

const REVOKE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_assignments",
  action: "revoke" as const
};

type RevokeAssignmentBody = {
  revokeReason?: unknown;
};

type RevokePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  revokeReason: string;
  requestHash: string;
};

/**
 * `POST /api/v1/identity/business-scope/assignments/{id}/revoke` (Issue #180)
 * — revoke an active business-scope assignment. High-risk mutation: requires
 * `Idempotency-Key`, reason-required, audited `critical`. Permission-gated
 * (`identity_access.business_scope_assignments.revoke`).
 *
 * NOTE (SoD seam, #181): mini pre-fetched the target's scope and passed
 * `sodScopeType`/`sodScopeId` + a hierarchy port to `authorizeInTransaction`
 * for hierarchy-aware segregation-of-duties matching at this chokepoint.
 * That is deliberately omitted here — #180 is the generic scope foundation;
 * #181 re-adds the SoD chokepoint to this route.
 *
 * ADR-0193 step 4: default `write` class (revocation is containment, per the
 * 2026-12-17 owner decision). The route administers access, so it refuses every
 * machine credential.
 */
export const POST = defineTenantRoute<RevokePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const assignmentId = params.id;
    if (!assignmentId) {
      return fail(400, "VALIDATION_ERROR", "Assignment id is required.");
    }

    const idempotencyKey = request.headers.get("idempotency-key");

    const bodyRead = await readJsonBody<RevokeAssignmentBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = (bodyRead.value ?? {}) as RevokeAssignmentBody;

    return {
      idempotencyKey,
      malformed: Boolean(bodyRead.malformed),
      revokeReason:
        typeof body.revokeReason === "string" ? body.revokeReason : "",
      requestHash: computeRequestHash({
        ...body,
        id: assignmentId,
        action: "revoke"
      })
    };
  },
  authorize: REVOKE_GUARD,
  handler: async ({ tx, tenantId, auth, params, prepared, locals }) => {
    const assignmentId = params.id as string;
    const correlationId = locals.correlationId;
    const { idempotencyKey, requestHash } = prepared;

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (prepared.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const idProblem = malformedIdProblem({ id: assignmentId });

    if (idProblem) {
      return fail(400, "VALIDATION_ERROR", idProblem);
    }

    const existingIdempotency = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existingIdempotency) {
      if (existingIdempotency.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existingIdempotency.responseBody, {
        status: existingIdempotency.responseStatus
      });
    }

    const result = await revokeBusinessScopeAssignment(
      tx,
      tenantId,
      auth.context.tenantUserId,
      assignmentId,
      { revokeReason: prepared.revokeReason },
      correlationId
    );

    if (!result.ok) {
      if (result.reason === "validation") {
        return fail(
          400,
          "VALIDATION_ERROR",
          result.errors
            .map((error) => `${error.field}: ${error.message}`)
            .join("; ")
        );
      }
      if (result.reason === "not_found") {
        return fail(404, "NOT_FOUND", "Business-scope assignment not found.");
      }
      return fail(
        409,
        "ALREADY_REVOKED",
        "Business-scope assignment is not active."
      );
    }

    const successResponse = ok({ assignment: result.assignment });
    const successBody = await successResponse.clone().json();

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );

    return successResponse;
  }
});
