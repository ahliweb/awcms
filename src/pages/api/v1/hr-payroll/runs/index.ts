import { fail, ok } from "../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { listRuns } from "../../../../../modules/hr-payroll/application/hr-payroll-run-store";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/runs` — payroll runs, newest first, keyset paginated
 * (`?cursor=`), optionally of one `periodId`. State, counts and totals; no person.
 * The total of a run with one employee is that person's pay, so the read is
 * audited, and a caller confined to a business scope is refused.
 */
export const GET = defineTenantRoute<{
  periodId?: string;
  cursor: ReturnType<typeof decodeKeysetCursor>;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const periodId = url.searchParams.get("periodId");
    const cursorText = url.searchParams.get("cursor");
    const cursor = cursorText ? decodeKeysetCursor(cursorText) : null;

    if (periodId && !asUuid(periodId)) {
      return badId("periodId");
    }

    if (cursorText && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is not valid.");
    }

    return { periodId: asUuid(periodId) ?? undefined, cursor };
  },
  authorize: HR_PAYROLL_GUARDS.runs.read,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.runs.read
    );

    if (refused) return refused;

    const { tenantUserId } = auth.context;
    const page = await listRuns(
      tx,
      tenantId,
      { periodId: prepared.periodId },
      prepared.cursor ?? undefined
    );

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: tenantUserId,
      permission: "hr_payroll.runs.read",
      itemCount: page.runs.length,
      resourceIds: page.runs.map((run) => run.id),
      correlationId: locals.correlationId
    });

    return ok(page, {}, { "cache-control": "private, no-store" });
  }
});
