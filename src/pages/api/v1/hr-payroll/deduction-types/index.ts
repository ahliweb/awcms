import { fail, ok } from "../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  createDeductionType,
  listDeductionTypes
} from "../../../../../modules/hr-payroll/application/hr-payroll-deduction-type-store";
import {
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validateDeductionType,
  type DeductionTypeInput
} from "../../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `GET /api/v1/hr-payroll/deduction-types` — what the tenant may take from pay,
 * newest version first, withdrawn ones included, keyset paginated (`?cursor=`). No
 * person and no amount.
 */
export const GET = defineTenantRoute<{
  cursor: ReturnType<typeof decodeKeysetCursor>;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const text = url.searchParams.get("cursor");
    const cursor = text ? decodeKeysetCursor(text) : null;

    return text && !cursor
      ? fail(400, "VALIDATION_ERROR", "cursor is not valid.")
      : { cursor };
  },
  authorize: HR_PAYROLL_GUARDS.deductionTypes.read,
  handler: async ({ tx, tenantId, prepared, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.deductionTypes.read
    );

    if (refused) return refused;

    return ok(
      await listDeductionTypes(tx, tenantId, prepared.cursor ?? undefined)
    );
  }
});

/**
 * `POST /api/v1/hr-payroll/deduction-types` — draft a deduction type: a code, the
 * legal ground the tenant relies on, and where the evidence is kept. The next
 * version when the code exists. Not usable until somebody else publishes it, and
 * never edited. `Idempotency-Key` required. Audited.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: DeductionTypeInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validateDeductionType);

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.deductionTypes.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.deductionTypes.create
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_deduction_type_create",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      prepared.input,
      async () => ({
        status: 201,
        body: await createDeductionType(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input
        )
      })
    );
  }
});
