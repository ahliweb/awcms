/**
 * No payroll resource is a sync resource (Issue #957, security review PS-20,
 * `docs/awcms/hr-payroll.md` section 17).
 *
 * An offline sync node receives only the event types in
 * SYNC_REPLICABLE_EVENT_TYPES. Payroll data must never reach a node, so no
 * entry may name the payroll family: a payroll table (`isPayrollTable`) or a
 * payroll word as a whole segment of an event type. Each case plants a
 * violation, so the check is observed failing.
 */
import { describe, expect, test } from "bun:test";

import { isPayrollTable } from "../src/modules/_shared/payroll-data-boundary";
import { SYNC_REPLICABLE_EVENT_TYPES } from "../src/modules/sync-storage/domain/sync-replication";

/** A payroll word as a whole segment, split on `.`, `_` or `-`. */
const PAYROLL_SEGMENT =
  /(?:^|[._-])(?:payroll|payslip|payout|compensation|salary|wage)s?(?:$|[._-])/i;

function findPayrollSyncResources(resources: readonly string[]): string[] {
  return resources.filter(
    (resource) => isPayrollTable(resource) || PAYROLL_SEGMENT.test(resource)
  );
}

describe("no payroll resource is a sync resource", () => {
  test("the live sync registry names no payroll table or payroll event", () => {
    expect(findPayrollSyncResources(SYNC_REPLICABLE_EVENT_TYPES)).toEqual([]);
  });

  test.each([
    "awcms_hr_payslips",
    "awcms_hr_compensation",
    "awcms_hr_payout_accounts",
    "awcms_hr_payroll_run_lines"
  ])("a planted payroll table %s as a sync resource is caught", (table) => {
    expect(findPayrollSyncResources([table])).toEqual([table]);
  });

  test.each([
    "hr_payroll.run.posted",
    "awcms.hr-payroll.payslip.issued",
    "awcms.hr.payroll_run.posted",
    "awcms.hr.payout_account.created"
  ])("a planted payroll event %s as a sync resource is caught", (event) => {
    expect(findPayrollSyncResources([event])).toEqual([event]);
  });

  test("names that only contain a payroll word inside a segment are left alone", () => {
    expect(
      findPayrollSyncResources([
        "awcms.hr.payrollish.recorded",
        "awcms.domain-event-runtime.sample.recorded",
        "awcms.hr-workforce.leave.approved",
        "awcms.hr.attendance.recorded"
      ])
    ).toEqual([]);
  });
});
