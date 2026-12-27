import { fail, ok } from "../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  createPeriod,
  listPeriods
} from "../../../../modules/hr-payroll/application/hr-payroll-period-store";
import {
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePeriod,
  type PeriodInput
} from "../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `GET /api/v1/hr-payroll/periods` — the payroll calendar, latest period first,
 * voided periods included, keyset paginated (`?cursor=`). Dates and a status; no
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
  authorize: HR_PAYROLL_GUARDS.periods.read,
  handler: async ({ tx, tenantId, prepared, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.periods.read
    );

    if (refused) return refused;

    return ok(await listPeriods(tx, tenantId, prepared.cursor ?? undefined));
  }
});

/**
 * `POST /api/v1/hr-payroll/periods` — add a period. A tenant has one calendar: a
 * month key is used once and periods never overlap (409). A period cannot be
 * changed or deleted afterwards; a mistyped one is voided and added again.
 * `Idempotency-Key` required.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: PeriodInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validatePeriod);

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.periods.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.periods.create
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_period_create",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      prepared.input,
      async () => {
        const result = await createPeriod(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input
        );

        return result.outcome === "ok"
          ? { status: 201, body: result.period }
          : fail(
              409,
              "PERIOD_CONFLICT",
              "This month already has a period, or the dates overlap another period."
            );
      }
    );
  }
});
