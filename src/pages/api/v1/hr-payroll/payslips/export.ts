import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { readRunId } from "../../../../../modules/hr-payroll/application/hr-payroll-payslip-route-support";
import { exportRunPayslips } from "../../../../../modules/hr-payroll/application/hr-payroll-payslip-store";
import { refuseScopeConfinedCaller } from "../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { getMfaStatus } from "../../../../../modules/identity-access/application/mfa";
import { requireStepUp } from "../../../../../modules/identity-access/application/mfa-session-assurance";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";

/**
 * `GET /api/v1/hr-payroll/payslips/export?runId=` — the totals of every payslip of one
 * run, in one answer. High-risk: its own permission, and a person with an enrolled
 * factor needs a recent step-up (ADR-0141 section 4). Every export is recorded at
 * `warning`, never coalesced; if that fails, nothing is returned. No name, account or
 * line is in it.
 */
export const GET = defineTenantRoute<{ runId: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ url }) => {
    const runId = readRunId(url);

    return runId instanceof Response ? runId : { runId };
  },
  authorize: HR_PAYROLL_GUARDS.payslips.export,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.payslips.export
    );

    if (refused) return refused;

    const mfa = await getMfaStatus(tx, tenantId, auth.context.identityId);

    if (mfa.enabled) {
      const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

      if (!stepUp.ok) return stepUp.denied;
    }

    const result = await exportRunPayslips(tx, tenantId, prepared.runId);

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Payroll run not found.");
    }

    if (result.outcome === "too_large") {
      return fail(
        409,
        "RUN_TOO_LARGE",
        "This run holds more payslips than one export returns."
      );
    }

    await recordSensitiveRead(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      permission: "hr_payroll.payslips.export",
      itemCount: result.payslips.length,
      resourceIds: result.payslips.map((payslip) => payslip.id),
      correlationId: locals.correlationId
    });

    return ok(
      { runId: prepared.runId, payslips: result.payslips },
      {},
      { "cache-control": "private, no-store" }
    );
  }
});
