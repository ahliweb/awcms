/** Request bodies of `hr_payroll` (Issue #957, Issue #960): each field has its refusals. */
import { describe, expect, test } from "bun:test";

import {
  validateCompensationProposal,
  validateDeductionType,
  validateEmptyBody,
  validatePeriod,
  validateReversal,
  validateRun,
  validateRunCancel,
  validateRunStep,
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
const DEDUCTION = {
  code: "loan_repayment",
  legalGround: "Clause 7 of the invented company rules",
  evidenceScope: "type",
  evidenceRef: "doc:2099/7"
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

describe("a deduction type", () => {
  test("is accepted with one document for all, or with one per line", () => {
    expect(validateDeductionType(DEDUCTION)).toEqual({
      valid: true,
      value: DEDUCTION
    } as never);

    const { evidenceRef: _ref, ...without } = DEDUCTION;

    for (const body of [without, { ...without, evidenceRef: null }]) {
      expect(
        validateDeductionType({ ...body, evidenceScope: "line" })
      ).toMatchObject({ valid: true, value: { evidenceRef: null } });
    }
  });

  test("a document of the type and a document per line exclude each other", () => {
    expect(
      refused(validateDeductionType({ ...DEDUCTION, evidenceScope: "line" }))
    ).toEqual(["evidenceRef"]);
    expect(
      refused(validateDeductionType({ ...DEDUCTION, evidenceRef: null }))
    ).toEqual(["evidenceRef"]);
  });

  test("is an object with known keys only", () => {
    for (const raw of NOT_A_BODY) {
      expect(refused(validateDeductionType(raw))).toContain("body");
    }

    for (const key of ["status", "version", "createdBy", "tenantId", "id"]) {
      expect(
        refused(validateDeductionType({ ...DEDUCTION, [key]: "x" }))
      ).toEqual([key]);
    }
  });

  const BAD: Record<string, unknown[]> = {
    code: [...WRONG_TYPES, "Loan", "1loan", "a b", "a".repeat(41)],
    legalGround: [
      ...WRONG_TYPES,
      "ab",
      " padded",
      "padded ",
      "two\nlines",
      "two\u2028lines",
      "nul\u0000",
      "\ud800 lone",
      "x".repeat(301)
    ],
    evidenceScope: [...WRONG_TYPES, "both", "Type"],
    evidenceRef: [5, true, {}, [], "", "has space", "/x", "a".repeat(121)]
  };

  for (const [field, values] of Object.entries(BAD)) {
    test(`refuses a wrong ${field}`, () => {
      for (const value of values) {
        expect({
          value,
          fields: refused(
            validateDeductionType({ ...DEDUCTION, [field]: value })
          )
        }).toEqual({ value, fields: [field] });
      }
    });
  }

  test("counts characters, not UTF-16 units", () => {
    const ground = "\u{1F4C4}".repeat(300);

    expect(
      validateDeductionType({ ...DEDUCTION, legalGround: ground }).valid
    ).toBe(true);
  });
});

describe("the steps of a run", () => {
  const RUN = {
    periodId: "0B9A0C6E-1111-4111-8111-00000000000A",
    kind: "off_cycle",
    currencyCode: "XTS"
  };
  const REVERSAL = { periodId: RUN.periodId, reasonCode: "wrong_hours" };

  test("a new run is regular or off-cycle, never a reversal", () => {
    expect(validateRun(RUN)).toEqual({
      valid: true,
      value: { ...RUN, periodId: RUN.periodId.toLowerCase() }
    } as never);
    expect(validateRun({ ...RUN, kind: "regular" }).valid).toBe(true);
    expect(refused(validateRun({ ...RUN, kind: "reversal" }))).toEqual([
      "kind"
    ]);
    expect(refused(validateRun({}))).toEqual([
      "periodId",
      "kind",
      "currencyCode"
    ]);
  });

  test("a step names one calculation, as a whole number", () => {
    expect(validateRunStep({ calculationRevision: 3 })).toEqual({
      valid: true,
      value: { calculationRevision: 3 }
    } as never);

    for (const calculationRevision of [
      undefined,
      ...WRONG_TYPES.filter((value) => value !== 5),
      0,
      -1,
      1.5,
      "1",
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1
    ]) {
      expect(refused(validateRunStep({ calculationRevision }))).toEqual([
        "calculationRevision"
      ]);
    }
  });

  test("a cancellation and a reversal carry a code, not free text", () => {
    expect(validateRunCancel({ reasonCode: "wrong_input" }).valid).toBe(true);
    expect(validateReversal(REVERSAL)).toEqual({
      valid: true,
      value: { ...REVERSAL, periodId: RUN.periodId.toLowerCase() }
    } as never);

    for (const reasonCode of [...WRONG_TYPES, "Free text", "a".repeat(41)]) {
      expect(refused(validateRunCancel({ reasonCode }))).toEqual([
        "reasonCode"
      ]);
      expect(refused(validateReversal({ ...REVERSAL, reasonCode }))).toEqual([
        "reasonCode"
      ]);
    }
  });

  test("each is an object with known keys only", () => {
    for (const [validate, body] of [
      [validateRun, RUN],
      [validateRunStep, { calculationRevision: 1 }],
      [validateRunCancel, { reasonCode: "wrong_input" }],
      [validateReversal, REVERSAL]
    ] as [(raw: unknown) => Validated<unknown>, object][]) {
      for (const raw of NOT_A_BODY) {
        expect(refused(validate(raw))).toContain("body");
      }

      for (const extra of ["status", "correctsRunId", "approvedBy"]) {
        expect(refused(validate({ ...body, [extra]: "x" }))).toEqual([extra]);
      }
    }
  });
});
