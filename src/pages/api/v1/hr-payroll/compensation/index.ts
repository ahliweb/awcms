import { fail, ok } from "../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  projectStoredCompensationBody,
  toCompensationReceipt
} from "../../../../../modules/hr-payroll/application/hr-payroll-compensation-receipt";
import {
  listCompensation,
  proposeCompensation
} from "../../../../../modules/hr-payroll/application/hr-payroll-compensation-store";
import {
  asUuid,
  badId,
  compensationRefusal,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  COMPENSATION_STATUSES,
  validateCompensationProposal,
  type CompensationProposal,
  type CompensationStatus
} from "../../../../../modules/hr-payroll/domain/hr-payroll-validation";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

type ListPrepared = {
  employmentId?: string;
  status?: CompensationStatus;
  cursor: ReturnType<typeof decodeKeysetCursor>;
};

/**
 * `GET /api/v1/hr-payroll/compensation` — compensation versions, newest proposal
 * first, keyset paginated (`?cursor=`), optionally for one `employmentId` or
 * `status`. A list carries NO amount; read one version for that. It still says
 * whose pay changed and when, so the read is audited (finding PS-18). A caller
 * confined to a business scope is refused (finding PS-06).
 */
export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const employmentId = url.searchParams.get("employmentId");
    const status = url.searchParams.get("status");
    const cursorText = url.searchParams.get("cursor");
    const cursor = cursorText ? decodeKeysetCursor(cursorText) : null;

    if (employmentId && !asUuid(employmentId)) {
      return badId("employmentId");
    }

    if (
      status &&
      !(COMPENSATION_STATUSES as readonly string[]).includes(status)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `status must be one of ${COMPENSATION_STATUSES.join(", ")}.`
      );
    }

    if (cursorText && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is not valid.");
    }

    return {
      employmentId: asUuid(employmentId) ?? undefined,
      status: (status as CompensationStatus | null) || undefined,
      cursor
    };
  },
  authorize: HR_PAYROLL_GUARDS.compensation.read,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.compensation.read
    );

    if (refused) return refused;

    const page = await listCompensation(
      tx,
      tenantId,
      { employmentId: prepared.employmentId, status: prepared.status },
      prepared.cursor ?? undefined
    );

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_payroll.compensation.read",
      itemCount: page.compensation.length,
      resourceIds: page.compensation.map((version) => version.id),
      correlationId: locals.correlationId
    });

    return ok(page, {}, { "cache-control": "private, no-store" });
  }
});

type CreatePrepared = { idempotencyKey: string; input: CompensationProposal };

/**
 * `POST /api/v1/hr-payroll/compensation` — propose a compensation version. It
 * changes nobody's pay until somebody else approves it. Refused for your own
 * employment (403), for a date on or before a locked period (409) and for a
 * second open proposal of the same date (409); a date in the past needs a
 * `reasonCode` (400). `Idempotency-Key` required, audited without the amount. The
 * answer is a receipt without amount or employee.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(
      request,
      validateCompensationProposal
    );

    return input instanceof Response ? input : { idempotencyKey, input };
  },
  authorize: HR_PAYROLL_GUARDS.compensation.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.compensation.create
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_compensation_propose",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      prepared.input,
      async () => {
        const result = await proposeCompensation(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.input
        );

        return result.outcome === "ok"
          ? { status: 201, body: toCompensationReceipt(result.compensation) }
          : compensationRefusal(result);
      },
      projectStoredCompensationBody
    );
  }
});
