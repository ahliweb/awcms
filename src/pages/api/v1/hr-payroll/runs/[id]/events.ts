import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  badId
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { listRunEvents } from "../../../../../../modules/hr-payroll/application/hr-payroll-run-store";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { recordSensitiveRead } from "../../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/runs/{id}/events` — every step of a run: who took it, when, for
 * which calculation and in which mode. In the order they were taken, keyset paginated
 * (`?cursor=`). No amount and no employee who is paid. It has the permission of the run and
 * is recorded as a read of it, in the same transaction. A caller confined to a business
 * scope is refused.
 */
export const GET = defineTenantRoute<{
  id: string;
  cursor: ReturnType<typeof decodeKeysetCursor>;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params, url }) => {
    const id = asUuid(params.id);
    const cursorText = url.searchParams.get("cursor");
    const cursor = cursorText ? decodeKeysetCursor(cursorText) : null;

    if (!id) return badId();

    return cursorText && !cursor
      ? fail(400, "VALIDATION_ERROR", "cursor is not valid.")
      : { id, cursor };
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
    const page = await listRunEvents(
      tx,
      tenantId,
      prepared.id,
      prepared.cursor ?? undefined
    );

    if (!page) {
      return fail(404, "RESOURCE_NOT_FOUND", "Payroll run not found.");
    }

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: tenantUserId,
      permission: "hr_payroll.runs.read",
      itemCount: page.events.length,
      resourceIds: [prepared.id],
      correlationId: locals.correlationId
    });

    return ok(page, {}, { "cache-control": "private, no-store" });
  }
});
