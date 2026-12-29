/**
 * Commission and a restriction of processing, the pure parts (Issue #2462,
 * ADR-0203): the body of a decision, and the switch of payroll that refuses
 * while commission does not ask.
 */
import { describe, expect, test } from "bun:test";

import {
  evaluatePayrollCommissionRestriction,
  PAYROLL_COMMISSION_RESTRICTION_REASON
} from "../src/modules/_shared/payroll-commission-restriction-gate";
import { PROCESSING_COVERAGE } from "../src/modules/_shared/processing-coverage";
import { validateRestrictionDecision } from "../src/modules/hr-commission/domain/hr-commission-restriction";

const NOT_ASKING = PROCESSING_COVERAGE.map((entry) =>
  entry.processing === "commission" ? { ...entry, asks: false } : entry
);

const BODY = {
  decision: "proceed",
  legalGround: "law_forbids",
  reason: "Checked against the duty to pay."
};

describe("payroll is not switched on while commission does not ask", () => {
  test("refused for payroll, whatever else asks", () => {
    expect(
      evaluatePayrollCommissionRestriction("hr_payroll", NOT_ASKING)
    ).toEqual({ reason: PAYROLL_COMMISSION_RESTRICTION_REASON });
  });

  test("a coverage list without commission refuses too", () => {
    expect(
      evaluatePayrollCommissionRestriction("hr_payroll", [])
    ).not.toBeNull();
  });

  test("allowed now that commission asks, and no other module is touched", () => {
    expect(evaluatePayrollCommissionRestriction("hr_payroll")).toBeNull();
    expect(
      evaluatePayrollCommissionRestriction("hr_commission", NOT_ASKING)
    ).toBeNull();
  });
});

describe("the body of a decision", () => {
  test("a decision, a legal ground and a reason", () => {
    expect(validateRestrictionDecision(BODY)).toEqual({
      valid: true,
      value: BODY as never
    });
  });

  test.each([
    ["body", null],
    ["body", []],
    ["decision", { ...BODY, decision: "lift" }],
    ["decision", { ...BODY, decision: undefined }],
    ["legalGround", { ...BODY, legalGround: "consent" }],
    ["legalGround", { ...BODY, legalGround: undefined }],
    ["reason", { ...BODY, reason: "short" }],
    ["reason", { ...BODY, reason: "x".repeat(2001) }],
    ["reason", { ...BODY, reason: 12345678 }],
    ["reason", { ...BODY, reason: "with a null \u0000 inside" }],
    ["reason", { ...BODY, reason: "half a pair \ud800 inside" }],
    ["amount", { ...BODY, amount: "1.00" }]
  ])("refuses a wrong %s", (field, body) => {
    const result = validateRestrictionDecision(body);

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.map((error) => error.field)).toContain(field);
    }
  });
});
