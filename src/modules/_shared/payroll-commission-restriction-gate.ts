/**
 * Payroll cannot be switched on while commission does not ask about a processing
 * restriction (Issue #2462, ADR-0203 section 7 point 3): payroll pays
 * commission, so a restricted person would be paid through a path that never
 * asked. `tests/processing-coverage.test.ts` keeps the list true to the code.
 */
import {
  PROCESSING_COVERAGE,
  type ProcessingCoverageEntry
} from "./processing-coverage";
import { isPayrollAddendumGatedModule } from "./payroll-dpia-addendum-gate";

export const PAYROLL_COMMISSION_RESTRICTION_REASON =
  "Payroll cannot be switched on while commission does not ask about a processing restriction.";

/**
 * `null` when there is no objection. A list without a commission line is a
 * refusal too.
 */
export function evaluatePayrollCommissionRestriction(
  moduleKey: string,
  coverage: readonly ProcessingCoverageEntry[] = PROCESSING_COVERAGE
): { reason: string } | null {
  if (!isPayrollAddendumGatedModule(moduleKey)) return null;

  return coverage.some(
    (entry) => entry.processing === "commission" && entry.asks
  )
    ? null
    : { reason: PAYROLL_COMMISSION_RESTRICTION_REASON };
}
