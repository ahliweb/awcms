import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { processingRestrictionPortAdapter } from "../../../../../modules/data-lifecycle/application/processing-restriction-port-adapter";
import {
  commissionCaller,
  coveredOfficeIds
} from "../../../../../modules/hr-commission/application/commission-scope";
import { restrictionRefusal } from "../../../../../modules/hr-commission/application/hr-commission-accrual-route-support";
import {
  listRestrictionHolds,
  parseRestrictionHoldCursor
} from "../../../../../modules/hr-commission/application/hr-commission-restriction";
import { HR_COMMISSION_GUARDS } from "../../../../../modules/hr-commission/domain/hr-commission-permissions";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

type Prepared = { cursor: ReturnType<typeof parseRestrictionHoldCursor> };

/**
 * `GET /api/v1/hr-commission/restriction-holds` — the commission steps that wait,
 * or waited, because the processing of the person is restricted and that have not
 * been taken (Issue #2462, ADR-0203), newest first, keyset paginated. No amount
 * and no reason text. Limited to the offices of the caller.
 */
export const GET = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const cursorText = url.searchParams.get("cursor");
    const cursor = cursorText ? parseRestrictionHoldCursor(cursorText) : null;

    if (cursorText && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is not valid.");
    }

    return { cursor };
  },
  authorize: HR_COMMISSION_GUARDS.accruals.read,
  handler: async (context) => {
    const { tx, tenantId, auth, prepared, locals } = context;
    const page = await listRestrictionHolds(
      tx,
      tenantId,
      await coveredOfficeIds(
        commissionCaller(context),
        HR_COMMISSION_GUARDS.accruals.read
      ),
      processingRestrictionPortAdapter,
      prepared.cursor ?? undefined
    );

    if (page === null) {
      return restrictionRefusal({ outcome: "restriction_unknown" });
    }

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_commission.accruals.read",
      itemCount: page.holds.length,
      resourceIds: page.holds.map((hold) => hold.id),
      correlationId: locals.correlationId
    });

    return ok(page);
  }
});
