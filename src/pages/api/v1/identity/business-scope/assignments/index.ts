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
  createBusinessScopeAssignment,
  listBusinessScopeAssignments
} from "../../../../../../modules/identity-access/application/business-scope-assignment-service";
import { officeScopeHierarchyPortAdapter } from "../../../../../../modules/tenant-admin/application/office-scope-hierarchy-port-adapter";
import { collectSoDRuleDescriptors } from "../../../../../../modules/identity-access/domain/sod-rule-registry";
import { listModules } from "../../../../../../modules";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { bodyFieldProblem } from "../../../../../../modules/_shared/body-fields";
import { parseRealInstant } from "../../../../../../modules/_shared/calendar-date";
import { malformedIdProblem } from "../../../../../../modules/identity-access/domain/business-scope-id";

const IDEMPOTENCY_SCOPE = "identity_access_business_scope_assignment_create";

// SoD rule set for assignment-time conflict evaluation (Issue #181). Composed
// from the registry (base + any domain module that contributes rules); the base
// declares no SoD rules, so this is empty in a pure base and conflict
// detection is a no-op there.
const SOD_RULES = collectSoDRuleDescriptors(listModules());

// Composition root (Issue #180, provider chosen by ADR-0060): `tenant_admin`
// resolves `office` scopes against `awcms_offices` — the only real hierarchy
// the base owns — and returns `resolved: false` for every other scope type,
// which stays the fail-closed default. The reserved tenant-wide scope type
// never reaches the port at all (the service resolves it intrinsically, and
// requires it to name this tenant). `application`/`domain` code never imports
// an adapter; only this composition root does (ADR-0011).
const HIERARCHY_PORT = officeScopeHierarchyPortAdapter;

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_assignments",
  action: "read" as const
};

const CREATE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_assignments",
  action: "create" as const
};

type ListPrepared = {
  status: "active" | "expired" | "revoked" | undefined;
  tenantUserId: string | undefined;
  scopeType: string | undefined;
};

/** `GET /api/v1/identity/business-scope/assignments` (Issue #180) — list this tenant's business-scope assignments, optionally filtered by `status`/`tenantUserId`/`scopeType`. */
export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const statusParam = url.searchParams.get("status");
    const tenantUserIdParam = url.searchParams.get("tenantUserId");
    const scopeTypeParam = url.searchParams.get("scopeType");

    if (
      statusParam &&
      statusParam !== "active" &&
      statusParam !== "expired" &&
      statusParam !== "revoked"
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        'status must be "active", "expired", or "revoked".'
      );
    }

    const idProblem = malformedIdProblem({ tenantUserId: tenantUserIdParam });

    if (idProblem) {
      return fail(400, "VALIDATION_ERROR", idProblem);
    }

    return {
      // Passed through untouched, as before the move (an absent filter reaches
      // the service as the raw query value, not as `undefined`).
      status: statusParam as ListPrepared["status"],
      tenantUserId: tenantUserIdParam ?? undefined,
      scopeType: scopeTypeParam ?? undefined
    };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared }) => {
    const assignments = await listBusinessScopeAssignments(tx, tenantId, {
      status: prepared.status,
      tenantUserId: prepared.tenantUserId,
      scopeType: prepared.scopeType
    });

    return ok({ assignments });
  }
});

const CREATE_FIELDS = {
  tenantUserId: "string",
  roleId: "string",
  scopeType: "string",
  scopeId: "string",
  effectiveFrom: "string",
  effectiveTo: "string",
  isTemporary: "boolean",
  reason: "string"
} as const;

type CreateAssignmentBody = Partial<
  Record<keyof typeof CREATE_FIELDS, unknown>
>;

type CreatePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  fieldProblem: string | null;
  tenantUserId: string;
  roleId: string | null;
  scopeType: string;
  scopeId: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  isTemporary: boolean;
  reason: string | null;
  requestHash: string;
};

/**
 * `POST /api/v1/identity/business-scope/assignments` (Issue #180) — create a business-scope assignment. Permission-gated (`identity_access.business_scope_assignments.create`), scope validated through `BusinessScopeHierarchyPort`, self-grant denied, bounded by what the granter holds (ADR-0191 amendment 4). High-risk mutation: requires `Idempotency-Key`.
 *
 * ADR-0193 step 4: `sensitive_write` (it confers a scoped role). The route
 * confers access, so it refuses every machine credential (its `create` action
 * is inside the ADR-0092 write ceiling, so the declaration is what keeps a
 * write-class credential out).
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = request.headers.get("idempotency-key");

    const bodyRead = await readJsonBody<CreateAssignmentBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    const body = (bodyRead.value ?? {}) as CreateAssignmentBody;

    return {
      idempotencyKey,
      malformed: Boolean(bodyRead.malformed),
      fieldProblem:
        bodyFieldProblem(body, CREATE_FIELDS) ??
        malformedIdProblem({
          tenantUserId: body.tenantUserId as string | undefined,
          roleId: body.roleId as string | undefined,
          scopeId: body.scopeId as string | undefined
        }),
      tenantUserId:
        typeof body.tenantUserId === "string" ? body.tenantUserId : "",
      roleId: typeof body.roleId === "string" ? body.roleId : null,
      scopeType: typeof body.scopeType === "string" ? body.scopeType : "",
      scopeId: typeof body.scopeId === "string" ? body.scopeId : "",
      effectiveFrom:
        typeof body.effectiveFrom === "string"
          ? parseRealInstant(body.effectiveFrom)
          : new Date(),
      effectiveTo:
        typeof body.effectiveTo === "string"
          ? parseRealInstant(body.effectiveTo)
          : null,
      isTemporary: body.isTemporary === true,
      reason: typeof body.reason === "string" ? body.reason : null,
      requestHash: computeRequestHash(body)
    };
  },
  authorize: CREATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, now, locals }) => {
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

    if (!prepared.tenantUserId) {
      return fail(400, "VALIDATION_ERROR", "tenantUserId is required.");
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

    const result = await createBusinessScopeAssignment(
      tx,
      tenantId,
      auth.context.tenantUserId,
      {
        tenantUserId: prepared.tenantUserId,
        roleId: prepared.roleId,
        scopeType: prepared.scopeType,
        scopeId: prepared.scopeId,
        effectiveFrom: prepared.effectiveFrom,
        effectiveTo: prepared.effectiveTo,
        isTemporary: prepared.isTemporary,
        reason: prepared.reason
      },
      { hierarchyPort: HIERARCHY_PORT, sodRules: SOD_RULES },
      now,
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
      if (result.reason === "tenant_user_not_found") {
        return fail(404, "NOT_FOUND", "Tenant user not found.");
      }
      if (result.reason === "role_not_found") {
        return fail(404, "NOT_FOUND", "Role not found.");
      }
      if (result.reason === "scope_unresolved") {
        return fail(
          400,
          "SCOPE_UNRESOLVED",
          "The requested scopeType/scopeId could not be resolved for this tenant."
        );
      }
      // ADR-0191 amendment 4, `enforce` only. Returned from inside the
      // transaction so the refusal's audit row commits; no idempotency record is
      // saved, so the key can be used again. Neither answer names a permission
      // or a scope.
      if (result.reason === "role_not_within_holdings") {
        return fail(
          409,
          "ROLE_NOT_WITHIN_HOLDINGS",
          "The role confers more than you hold."
        );
      }
      if (result.reason === "scope_not_within_holdings") {
        return fail(
          409,
          "SCOPE_NOT_WITHIN_HOLDINGS",
          "You can only assign a scope you hold, or one under it."
        );
      }
      if (result.reason === "sod_conflict") {
        // Fail-CLOSED on a detected, un-excepted segregation-of-duties
        // conflict (issue #181). The append-only evaluation rows were already
        // written inside the same transaction; the response carries only the
        // rule keys + severity (no PII).
        return fail(
          409,
          "SOD_CONFLICT",
          `Segregation-of-duties conflict: ${result.conflicts
            .map((conflict) => conflict.ruleKey)
            .join(", ")}. An approved exception is required to proceed.`
        );
      }
      // result.reason === "self_grant_denied"
      return fail(
        403,
        "SELF_GRANT_DENIED",
        "Granting a business-scope assignment to yourself is not allowed."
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
