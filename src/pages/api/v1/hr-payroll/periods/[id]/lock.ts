import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { lockPeriod } from "../../../../../../modules/hr-payroll/application/hr-payroll-period-store";
import {
  prepareDecision,
  runIdempotent,
  type DecisionPrepared
} from "../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import { getMfaStatus } from "../../../../../../modules/identity-access/application/mfa";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";

/**
 * `POST /api/v1/hr-payroll/periods/{id}/lock` — close a period for good; there is no
 * unlock. Only an open period that has ended, when every earlier period is locked or voided
 * and every run in it is paid, reversed or cancelled, or is a finalized reversal (409
 * otherwise). In strict mode refused with 403 for a person who prepared, approved,
 * finalized or paid a run of the period. High-risk: `Idempotency-Key` required, audited at
 * `critical`. Because the lock cannot be undone, a person with an enrolled factor needs a
 * recent step-up (ADR-0141 section 4). The permission does not require enrolment (section 6
 * does not list it), so the audit row says `not_enrolled` otherwise.
 */
export const POST = defineTenantRoute<DecisionPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: prepareDecision,
  authorize: HR_PAYROLL_GUARDS.periods.lock,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.periods.lock
    );

    if (refused) return refused;

    const mfa = await getMfaStatus(tx, tenantId, auth.context.identityId);

    if (mfa.enabled) {
      const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

      if (!stepUp.ok) return stepUp.denied;
    }

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_period_lock",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id },
      async () => {
        const result = await lockPeriod(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.id,
          mfa.enabled ? "satisfied" : "not_enrolled"
        );

        switch (result.outcome) {
          case "ok":
            return { status: 200, body: result.period };
          case "not_found":
            return fail(404, "RESOURCE_NOT_FOUND", "Payroll period not found.");
          case "invalid_state":
            return fail(
              409,
              "PERIOD_INVALID_STATE",
              `This period is already ${result.status}.`
            );
          case "worked_on_a_run":
            return fail(
              403,
              "PERIOD_LOCK_FORBIDDEN",
              "In strict mode a person who prepared, approved, finalized or paid a run of this period cannot lock it."
            );
          case "not_ended":
            return fail(
              409,
              "PERIOD_NOT_ENDED",
              "This period has not ended yet."
            );
          case "earlier_open":
            return fail(
              409,
              "EARLIER_PERIOD_OPEN",
              "An earlier period is still open. Lock or void it first."
            );
          case "open_runs":
            return fail(
              409,
              "PERIOD_HAS_OPEN_RUNS",
              "A run of this period is not finished. Pay, reverse or cancel it first."
            );
        }
      }
    );
  }
});
