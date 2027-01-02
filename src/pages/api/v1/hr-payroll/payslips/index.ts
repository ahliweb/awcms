import { fail, ok } from "../../../../../modules/_shared/api-response";
import type { KeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  ownPayslipGrant,
  readMine,
  readPayslipCursor,
  readRunId
} from "../../../../../modules/hr-payroll/application/hr-payroll-payslip-route-support";
import {
  listOwnPayslips,
  listPayslipsOfRun
} from "../../../../../modules/hr-payroll/application/hr-payroll-payslip-store";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

type Prepared = {
  cursor: KeysetCursor | undefined;
} & ({ mine: true } | { mine: false; runId: string });

/**
 * `GET /api/v1/hr-payroll/payslips` — keyset paginated (`?cursor=`), totals only.
 *
 * `?mine=true`: the caller's OWN released payslips, newest payment first. Needs no
 * role (an ownership grant on `payslips.read`), and reading one's own pay is not
 * recorded as a sensitive read.
 *
 * `?runId=`: the payslips of one run, by role only. Audited in the same transaction;
 * if that fails, nothing is returned. A caller confined to a business scope is
 * refused.
 */
export const GET = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const mine = readMine(url);

    if (mine instanceof Response) return mine;

    const page = readPayslipCursor(url);

    if (page instanceof Response) return page;
    if (mine) return { mine, cursor: page.cursor };

    const runId = readRunId(url);

    return runId instanceof Response
      ? runId
      : { mine, runId, cursor: page.cursor };
  },
  authorize: HR_PAYROLL_GUARDS.payslips.read,
  // Only the own list: the list of a run is reached through a role alone.
  ownershipGrant: async (context) =>
    context.prepared.mine
      ? ownPayslipGrant(context)
      : { granted: false, reason: "the payslips of a run are not one's own" },
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    if (prepared.mine) {
      return ok(
        await listOwnPayslips(
          tx,
          tenantId,
          auth.context.tenantUserId,
          prepared.cursor
        ),
        {},
        { "cache-control": "private, no-store" }
      );
    }

    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payslips.read
    );

    if (refused) return refused;

    const page = await listPayslipsOfRun(
      tx,
      tenantId,
      prepared.runId,
      prepared.cursor
    );

    if (!page) {
      return fail(404, "RESOURCE_NOT_FOUND", "Payroll run not found.");
    }

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_payroll.payslips.read",
      itemCount: page.payslips.length,
      resourceIds: page.payslips.map((payslip) => payslip.id),
      correlationId: locals.correlationId
    });

    return ok(page, {}, { "cache-control": "private, no-store" });
  }
});
