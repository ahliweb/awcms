import { ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  ownPayslipGrant,
  payslipNotFound
} from "../../../../../modules/hr-payroll/application/hr-payroll-payslip-route-support";
import {
  getOwnPayslip,
  getPayslip
} from "../../../../../modules/hr-payroll/application/hr-payroll-payslip-store";
import {
  asUuid,
  badId
} from "../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { authorizeInTransaction } from "../../../../../modules/identity-access/application/access-guard";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/payslips/{id}`.
 *
 * The employee it pays, once it is released: every component and deduction and the
 * correction notes. Needs no role (an ownership grant on `payslips.read`), and is not
 * recorded as a sensitive read.
 *
 * Anybody else needs the role: totals and notes, never the lines (those stay behind
 * `run_lines.read`), audited in the same transaction. Without the role the answer is
 * the 404 of an unknown id, so another person's payslip cannot be told from none.
 */
export const GET = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params }) => {
    const id = asUuid(params.id);

    return id ? { id } : badId();
  },
  authorize: HR_PAYROLL_GUARDS.payslips.read,
  ownershipGrant: (context) => ownPayslipGrant(context),
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const own = await getOwnPayslip(
      tx,
      tenantId,
      auth.context.tenantUserId,
      prepared.id
    );

    if (own) return ok(own, {}, { "cache-control": "private, no-store" });

    // The guard above may have been opened by ownership, which is no right to
    // anybody else's payslip: ask the roles alone.
    const byRole = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      HR_PAYROLL_GUARDS.payslips.read
    );

    if (!byRole.allowed) return payslipNotFound();

    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payslips.read
    );

    if (refused) return refused;

    const payslip = await getPayslip(tx, tenantId, prepared.id);

    if (!payslip) return payslipNotFound();

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_payroll.payslips.read",
      itemCount: 1,
      resourceIds: [payslip.id],
      correlationId: locals.correlationId
    });

    return ok(payslip, {}, { "cache-control": "private, no-store" });
  }
});
