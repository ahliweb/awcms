import { fail, ok } from "../../../../modules/_shared/api-response";
import { isRealDate } from "../../../../modules/_shared/calendar-date";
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
import { HR_PAYROLL_GUARDS } from "../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePeriod,
  type PeriodInput
} from "../../../../modules/hr-payroll/domain/hr-payroll-validation";

/**
 * `GET /api/v1/hr-payroll/periods` — the payroll calendar, latest period first,
 * paginated (`?cursor=`). Dates and a status; no person and no amount.
 */
export const GET = defineTenantRoute<{ startsBefore: string | null }>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const cursor = url.searchParams.get("cursor");

    return cursor && !isRealDate(cursor)
      ? fail(400, "VALIDATION_ERROR", "cursor is not valid.")
      : { startsBefore: cursor || null };
  },
  authorize: HR_PAYROLL_GUARDS.periods.read,
  handler: async ({ tx, tenantId, prepared }) =>
    ok(await listPeriods(tx, tenantId, prepared.startsBefore))
});

/**
 * `POST /api/v1/hr-payroll/periods` — add a period. A tenant has one calendar: a
 * month key is used once and periods never overlap (409). A period cannot be
 * changed or deleted afterwards. `Idempotency-Key` required. No machine credential.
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
  handler: async ({ tx, tenantId, auth, prepared, locals }) =>
    runIdempotent(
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
    )
});
