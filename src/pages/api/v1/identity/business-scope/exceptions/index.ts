import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import {
  createSoDConflictException,
  listSoDConflictExceptions
} from "../../../../../../modules/identity-access/application/sod-exception-service";
import { collectSoDRuleDescriptors } from "../../../../../../modules/identity-access/domain/sod-rule-registry";
import { listModules } from "../../../../../../modules";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { bodyFieldProblem } from "../../../../../../modules/_shared/body-fields";
import { parseRealInstant } from "../../../../../../modules/_shared/calendar-date";
import { malformedIdProblem } from "../../../../../../modules/identity-access/domain/business-scope-id";

const IDEMPOTENCY_SCOPE = "identity_access_sod_conflict_exception_create";

// The composed registry's SoD rules (base + any domain module that contributes
// rules). The base declares none; a domain module (or the fixture) contributes
// them. An exception can only be created against a KNOWN rule that ALLOWS
// exceptions.
const SOD_RULES = collectSoDRuleDescriptors(listModules());

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_exceptions",
  action: "read" as const
};

const CREATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_exceptions",
  action: "create" as const
};

type ExceptionStatus =
  "pending" | "approved" | "rejected" | "expired" | "revoked";

type ListPrepared = {
  status: ExceptionStatus | null;
  ruleKey: string | null;
};

/** `GET /api/v1/identity/business-scope/exceptions` (Issue #181) — list this tenant's SoD conflict exceptions, optionally filtered by `status`/`ruleKey`. Gated on `identity_access.business_scope_exceptions.read`. */
export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const statusParam = url.searchParams.get("status");
    const ruleKeyParam = url.searchParams.get("ruleKey");
    const validStatuses = [
      "pending",
      "approved",
      "rejected",
      "expired",
      "revoked"
    ];
    if (statusParam && !validStatuses.includes(statusParam)) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `status must be one of ${validStatuses.join(", ")}.`
      );
    }

    // Passed through untouched, as before the move.
    return {
      status: statusParam as ExceptionStatus | null,
      ruleKey: ruleKeyParam
    };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared }) => {
    const exceptions = await listSoDConflictExceptions(tx, tenantId, {
      status: prepared.status as ExceptionStatus | undefined,
      ruleKey: prepared.ruleKey ?? undefined
    });

    return ok({ exceptions });
  }
});

const CREATE_FIELDS = {
  ruleKey: "string",
  subjectTenantUserId: "string",
  scopeType: "string",
  scopeId: "string",
  justification: "string",
  effectiveFrom: "string",
  effectiveTo: "string"
} as const;

type CreateExceptionBody = Partial<Record<keyof typeof CREATE_FIELDS, unknown>>;

type CreatePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  fieldProblem: string | null;
  ruleKey: string;
  subjectTenantUserId: string;
  scopeType: string | null;
  scopeId: string | null;
  justification: string;
  effectiveFrom: Date;
  effectiveTo: Date;
  requestHash: string;
};

/**
 * `POST /api/v1/identity/business-scope/exceptions` (Issue #181) — request a SoD conflict exception (`status: "pending"`, requires separate approval). Gated on `identity_access.business_scope_exceptions.create`. High-risk mutation: requires `Idempotency-Key`.
 *
 * ADR-0193 step 4: default `write` class (the request is pending and confers
 * nothing until a separate approval). The route administers access, and its
 * `create` action is inside the ADR-0092 write ceiling, so the explicit
 * refusal is what keeps a write-class machine credential out.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = request.headers.get("idempotency-key");

    const bodyRead = await readJsonBody<CreateExceptionBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = (bodyRead.value ?? {}) as CreateExceptionBody;

    return {
      idempotencyKey,
      malformed: Boolean(bodyRead.malformed),
      fieldProblem:
        bodyFieldProblem(body, CREATE_FIELDS) ??
        malformedIdProblem({
          subjectTenantUserId: body.subjectTenantUserId as string | undefined,
          scopeId: body.scopeId as string | undefined
        }),
      ruleKey: typeof body.ruleKey === "string" ? body.ruleKey : "",
      subjectTenantUserId:
        typeof body.subjectTenantUserId === "string"
          ? body.subjectTenantUserId
          : "",
      scopeType: typeof body.scopeType === "string" ? body.scopeType : null,
      scopeId: typeof body.scopeId === "string" ? body.scopeId : null,
      justification:
        typeof body.justification === "string" ? body.justification : "",
      effectiveFrom:
        typeof body.effectiveFrom === "string"
          ? parseRealInstant(body.effectiveFrom)
          : new Date(),
      effectiveTo:
        typeof body.effectiveTo === "string"
          ? parseRealInstant(body.effectiveTo)
          : new Date(NaN),
      requestHash: computeRequestHash(body)
    };
  },
  authorize: CREATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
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

    if (!prepared.subjectTenantUserId) {
      return fail(400, "VALIDATION_ERROR", "subjectTenantUserId is required.");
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

    // After the lookup: a key that has an answer gets that answer, or a 409.
    if (prepared.fieldProblem) {
      return fail(400, "VALIDATION_ERROR", prepared.fieldProblem);
    }

    const result = await createSoDConflictException(
      tx,
      tenantId,
      auth.context.tenantUserId,
      prepared.subjectTenantUserId,
      {
        ruleKey: prepared.ruleKey,
        scopeType: prepared.scopeType,
        scopeId: prepared.scopeId,
        justification: prepared.justification,
        effectiveFrom: prepared.effectiveFrom,
        effectiveTo: prepared.effectiveTo
      },
      SOD_RULES,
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
      if (result.reason === "rule_not_found") {
        return fail(400, "RULE_NOT_FOUND", "Unknown SoD rule key.");
      }
      if (result.reason === "exception_not_allowed") {
        return fail(
          403,
          "EXCEPTION_NOT_ALLOWED",
          "This SoD rule does not allow exceptions."
        );
      }
      return fail(
        400,
        "EXCEEDS_MAX_DURATION",
        `Exception duration exceeds this rule's maximum of ${result.maxDurationDays} day(s).`
      );
    }

    const successResponse = ok({ exception: result.exception });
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
