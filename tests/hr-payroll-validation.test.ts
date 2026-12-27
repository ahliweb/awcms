/** Request bodies of `hr_payroll` (Issue #957): each field has its refusals. */
import { describe, expect, test } from "bun:test";

import {
  validateCompensationProposal,
  validateEmptyBody,
  validatePeriod,
  validateSodPolicy,
  type Validated
} from "../src/modules/hr-payroll/domain/hr-payroll-validation";

const PROPOSAL = {
  employmentId: "0B9A0C6E-1111-4111-8111-00000000000A",
  effectiveFrom: "2099-01-01",
  payBasis: "monthly",
  baseAmount: "1250000.50",
  currencyCode: "XTS",
  reasonCode: "annual_review"
};
const PERIOD = {
  periodKey: "2099-02",
  startsOn: "2099-02-01",
  endsOn: "2099-02-28",
  payDate: "2099-02-28"
};
const POLICY = { mode: "relaxed", reasonCode: "small_team" };

/** The fields a body is refused for. */
function refused(result: Validated<unknown>): string[] {
  return result.valid ? [] : result.errors.map((error) => error.field);
}

const NOT_A_BODY = [null, undefined, "text", 5, true, []];
const WRONG_TYPES = [null, 5, true, {}, [], ""];

describe("a compensation proposal", () => {
  test("is accepted, with the id in lower case and the amount untouched", () => {
    expect(validateCompensationProposal(PROPOSAL)).toEqual({
      valid: true,
      value: { ...PROPOSAL, employmentId: PROPOSAL.employmentId.toLowerCase() }
    } as never);
    const { reasonCode: _reason, ...without } = PROPOSAL;

    expect(validateCompensationProposal(without)).toMatchObject({
      valid: true,
      value: { reasonCode: null }
    });
  });

  test("is an object with known keys only", () => {
    for (const raw of NOT_A_BODY) {
      expect(refused(validateCompensationProposal(raw))).toContain("body");
    }

    for (const key of [
      "status",
      "tenantId",
      "proposedBy",
      "approvedBy",
      "id",
      "__proto__x"
    ]) {
      expect(
        refused(validateCompensationProposal({ ...PROPOSAL, [key]: "x" }))
      ).toEqual([key]);
    }
  });

  const BAD: Record<string, unknown[]> = {
    employmentId: [...WRONG_TYPES, "nope", `${PROPOSAL.employmentId}0`],
    effectiveFrom: [
      ...WRONG_TYPES,
      "2099-02-30",
      "2099-1-1",
      "1899-12-31",
      "2201-01-01",
      "2099-01-01T00:00:00Z"
    ],
    payBasis: [...WRONG_TYPES, "weekly", "Monthly"],
    baseAmount: [
      ...WRONG_TYPES,
      1250000.5,
      "-1",
      "+1",
      "1e6",
      "NaN",
      "Infinity",
      "1,000",
      "01",
      ".5",
      "5.",
      "1.12345",
      "1000000000000",
      " 1",
      "1\n"
    ],
    currencyCode: [...WRONG_TYPES, "xts", "XT", "XTSS", "X1S"],
    reasonCode: [
      5,
      true,
      {},
      [],
      "",
      "Annual review",
      "1st",
      "a".repeat(41),
      "note\n"
    ]
  };

  for (const [field, values] of Object.entries(BAD)) {
    test(`refuses a bad ${field}, and names only it`, () => {
      for (const value of values) {
        expect(
          refused(validateCompensationProposal({ ...PROPOSAL, [field]: value }))
        ).toEqual([field]);
      }
    });
  }

  test("accepts the edges of the amount", () => {
    for (const amount of ["0", "0.0001", "999999999999.9999"]) {
      expect(
        validateCompensationProposal({ ...PROPOSAL, baseAmount: amount }).valid
      ).toBe(true);
    }
  });
});

describe("a period", () => {
  test("is accepted, also when it starts in the month before", () => {
    expect(validatePeriod(PERIOD)).toEqual({ valid: true, value: PERIOD });
    expect(
      validatePeriod({
        ...PERIOD,
        startsOn: "2099-01-21",
        endsOn: "2099-02-20"
      }).valid
    ).toBe(true);
  });

  test("is an object with known keys only", () => {
    for (const raw of NOT_A_BODY) {
      expect(refused(validatePeriod(raw))).toContain("body");
    }

    expect(refused(validatePeriod({ ...PERIOD, status: "locked" }))).toEqual([
      "status"
    ]);
  });

  for (const field of Object.keys(PERIOD)) {
    test(`refuses a bad ${field}`, () => {
      for (const value of [...WRONG_TYPES, "2099-13", "2099-02-31", "soon"]) {
        expect(refused(validatePeriod({ ...PERIOD, [field]: value }))).toEqual([
          field
        ]);
      }
    });
  }

  test("refuses dates that do not belong together", () => {
    const cases: [Record<string, string>, string][] = [
      [{ endsOn: "2099-01-31" }, "endsOn"],
      [{ endsOn: "2099-04-04", payDate: "2099-04-04" }, "endsOn"],
      [{ payDate: "2099-01-31" }, "payDate"],
      [{ payDate: "2100-03-02" }, "payDate"],
      [{ periodKey: "2099-03" }, "periodKey"]
    ];

    for (const [change, field] of cases) {
      expect(refused(validatePeriod({ ...PERIOD, ...change }))).toContain(
        field
      );
    }
  });
});

describe("the segregation mode", () => {
  test("is one of two, with a reason code", () => {
    expect(validateSodPolicy(POLICY)).toEqual({
      valid: true,
      value: POLICY
    } as never);

    for (const mode of [...WRONG_TYPES, "off", "Strict"]) {
      expect(refused(validateSodPolicy({ ...POLICY, mode }))).toEqual(["mode"]);
    }

    for (const reasonCode of [...WRONG_TYPES, "Free text here", undefined]) {
      expect(refused(validateSodPolicy({ ...POLICY, reasonCode }))).toEqual([
        "reasonCode"
      ]);
    }

    expect(refused(validateSodPolicy({ ...POLICY, actor: "x" }))).toEqual([
      "actor"
    ]);

    for (const raw of NOT_A_BODY) {
      expect(refused(validateSodPolicy(raw))).toContain("body");
    }
  });
});

describe("a decision", () => {
  test("has no body, or an empty one", () => {
    for (const raw of [null, undefined, {}]) {
      expect(validateEmptyBody(raw).valid).toBe(true);
    }

    for (const raw of [{ amount: "5" }, [], "x", 0]) {
      expect(validateEmptyBody(raw).valid).toBe(false);
    }
  });
});
