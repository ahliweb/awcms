/**
 * The calculation of a regular run, without a database (Issue #960). Every figure is a
 * neutral example: no rate, ceiling or category of any law.
 */
import { describe, expect, test } from "bun:test";

import {
  calculateRegularPayroll,
  isOneMonth,
  planRules,
  type CalculationCompensation,
  type CalculationEmployee,
  type CalculationRuleSet
} from "../src/modules/hr-payroll/domain/hr-payroll-run-calculation";
import type { PayRuleVersion } from "../src/modules/hr-payroll/domain/hr-payroll-pay-rules";

const PERIOD = {
  startsOn: "2031-04-01",
  endsOn: "2031-04-30",
  payDate: "2031-04-28"
};
const SETTINGS = {
  basePayCountsInGross: true,
  basePayCountsInTaxable: true,
  prorationRoundingUnit: "1"
};

const compensation = (
  extra: Partial<CalculationCompensation> = {}
): CalculationCompensation => ({
  id: "c1",
  version: 1,
  effectiveFrom: "2030-01-01",
  payBasis: "monthly",
  baseAmount: "3000000.0000",
  currencyCode: "XTS",
  ...extra
});

const employee = (
  extra: Partial<CalculationEmployee> = {}
): CalculationEmployee => ({
  employmentId: "e1",
  profileId: "p1",
  deleted: false,
  hiredOn: "2030-01-01",
  terminatedOn: null,
  restricted: false,
  statusUndecided: false,
  compensations: [compensation()],
  ...extra
});

const version = (
  id: string,
  kind: PayRuleVersion["kind"],
  parameters: unknown,
  extra: Partial<PayRuleVersion> = {}
): PayRuleVersion =>
  ({
    id,
    status: "published",
    kind,
    parameters,
    effectiveFrom: "2030-01-01",
    effectiveTo: null,
    publishedAt: "2030-01-01T00:00:00.000000Z",
    baseRounding: null,
    resultRounding: { mode: "half_up", unit: "1" },
    ...extra
  }) as PayRuleVersion;

const fixed = (id: string, amount: string, extra = {}) =>
  version(id, "fixed", { amount }, extra);
const percent = (id: string, rate: string) =>
  version(id, "percent", {
    rate,
    baseFloor: null,
    baseCap: null,
    resultFloor: null,
    resultCap: null
  });

const set = (
  id: string,
  extra: Partial<CalculationRuleSet> = {}
): CalculationRuleSet => ({
  id,
  selectionBasis: "work_period",
  elementKind: "earning",
  elementCode: id,
  countsInGross: true,
  countsInTaxable: false,
  ruleBase: null,
  retiredFrom: null,
  deductionTypeId: null,
  versions: [fixed(`${id}-v1`, "100000")],
  ...extra
});

const run = (
  overrides: Partial<Parameters<typeof calculateRegularPayroll>[0]> = {}
) =>
  calculateRegularPayroll({
    period: PERIOD,
    currencyCode: "XTS",
    settings: SETTINGS,
    sets: [],
    employees: [employee()],
    ...overrides
  });

const codes = (result: ReturnType<typeof run>) =>
  result.findings.map((finding) => finding.code);
const amounts = (result: ReturnType<typeof run>) =>
  result.lines.map((line) => [line.elementCode, line.amount]);

describe("base pay", () => {
  test("a full period is the stored amount, not rounded", () => {
    const result = run({
      employees: [
        employee({
          compensations: [compensation({ baseAmount: "3000000.2500" })]
        })
      ]
    });

    expect(result.findings).toEqual([]);
    expect(result.lines).toEqual([
      {
        employmentId: "e1",
        elementKind: "earning",
        elementCode: "base_pay",
        amount: "3000000.2500",
        basis: "compensation",
        units: null,
        compensationId: "c1",
        deductionTypeId: null,
        ruleVersionId: null
      }
    ]);
  });

  test("a start inside the period is prorated by calendar days, half up to the unit", () => {
    const result = run({
      employees: [
        employee({
          hiredOn: "2031-04-16",
          compensations: [compensation({ baseAmount: "1000001" })]
        })
      ]
    });

    // 1000001 * 15 / 30 = 500000.5
    expect(amounts(result)).toEqual([["base_pay", "500001.0000"]]);
    expect(result.lines[0]).toMatchObject({
      basis: "calendar_days",
      units: 15
    });
  });

  test("the termination date is the last working day and is paid", () => {
    const result = run({
      employees: [employee({ terminatedOn: "2031-04-11" })]
    });

    expect(amounts(result)).toEqual([["base_pay", "1100000.0000"]]);
    expect(result.lines[0]).toMatchObject({ units: 11 });
  });

  test.each([
    ["on the first day of the period", { terminatedOn: "2031-04-01" }],
    [
      "on the day of hiring",
      { hiredOn: "2031-04-09", terminatedOn: "2031-04-09" }
    ]
  ] as const)("an employment that ends %s is one day of pay", (_, extra) => {
    const result = run({ employees: [employee(extra)] });

    expect(amounts(result)).toEqual([["base_pay", "100000.0000"]]);
    expect(result.lines[0]).toMatchObject({ units: 1 });
  });

  test("an amount the lines cannot hold is a finding, also for a full period", () => {
    const result = run({
      employees: [
        employee({
          compensations: [compensation({ baseAmount: "1000000000000" })]
        })
      ]
    });

    expect(codes(result)).toEqual(["amount_out_of_range"]);
    expect(result.lines).toEqual([]);
  });

  test("a change of pay gives one line per amount, and they add up to the rounded total", () => {
    const result = run({
      settings: { ...SETTINGS, prorationRoundingUnit: "100" },
      employees: [
        employee({
          compensations: [
            compensation({ baseAmount: "1000000" }),
            compensation({
              id: "c2",
              version: 2,
              effectiveFrom: "2031-04-11",
              baseAmount: "1000100"
            })
          ]
        })
      ]
    });

    // (1000000*10 + 1000100*20) / 30 = 1000066.66.. -> 1000100
    expect(
      result.lines.map((line) => [line.compensationId, line.amount])
    ).toEqual([
      ["c1", "333300.0000"],
      ["c2", "666800.0000"]
    ]);
  });

  test("a new version with the same amount changes nothing", () => {
    const result = run({
      employees: [
        employee({
          compensations: [
            compensation({ baseAmount: "1000000.5" }),
            compensation({
              id: "c2",
              version: 2,
              effectiveFrom: "2031-04-11",
              baseAmount: "1000000.5000"
            })
          ]
        })
      ]
    });

    expect(amounts(result)).toEqual([["base_pay", "1000000.5000"]]);
    expect(result.lines[0]!.compensationId).toBe("c2");
  });

  test.each([
    ["compensation_missing", { compensations: [] }],
    [
      "compensation_gap",
      { compensations: [compensation({ effectiveFrom: "2031-04-02" })] }
    ],
    [
      "currency_mismatch",
      { compensations: [compensation({ currencyCode: "XXX" })] }
    ],
    [
      "pay_basis_unsupported",
      { compensations: [compensation({ payBasis: "daily" })] }
    ],
    [
      "pay_basis_unsupported",
      { compensations: [compensation({ payBasis: "hourly" })] }
    ],
    ["employment_status_undecided", { statusUndecided: true }],
    ["processing_restricted", { restricted: true }]
  ] as const)("%s holds that person and nobody else", (code, extra) => {
    const result = run({
      employees: [
        employee(extra as Partial<CalculationEmployee>),
        employee({ employmentId: "e2", profileId: "p2" })
      ]
    });

    expect(result.findings).toEqual([
      { code, employmentId: "e1", ruleSetId: null }
    ]);
    expect(result.lines.map((line) => line.employmentId)).toEqual(["e2"]);
  });
});

describe("one person, several employments", () => {
  test("two employments of one profile hold both, also one after the other", () => {
    for (const second of [{}, { hiredOn: "2031-04-16" }]) {
      const result = run({
        employees: [
          employee({ terminatedOn: "2031-04-15" }),
          employee({ employmentId: "e2", ...second })
        ]
      });

      expect(result.findings).toEqual([
        { code: "multiple_employments", employmentId: "e1", ruleSetId: null },
        { code: "multiple_employments", employmentId: "e2", ruleSetId: null }
      ]);
      expect(result.lines).toEqual([]);
    }
  });

  test("a deleted employment is named and not paid, and the other one is", () => {
    const result = run({
      employees: [employee({ deleted: true }), employee({ employmentId: "e2" })]
    });

    expect(result.findings).toEqual([
      { code: "employment_deleted", employmentId: "e1", ruleSetId: null }
    ]);
    expect(result.lines.map((line) => line.employmentId)).toEqual(["e2"]);
  });
});

describe("a monthly period is exactly one month", () => {
  test.each([
    ["2031-04-01", "2031-04-30"],
    ["2031-03-26", "2031-04-25"],
    ["2031-12-26", "2032-01-25"],
    ["2031-02-01", "2031-02-28"],
    ["2032-02-01", "2032-02-29"],
    ["2031-01-28", "2031-02-27"],
    ["2032-01-29", "2032-02-28"],
    ["2031-12-31", "2032-01-30"]
  ])("%s to %s", (startsOn, endsOn) => {
    expect(isOneMonth(startsOn, endsOn)).toBe(true);
  });

  test.each([
    ["2031-04-01", "2031-04-28"],
    ["2031-04-01", "2031-05-01"],
    ["2032-02-01", "2032-02-28"],
    // The next month has no such day, so no end is accepted.
    ["2031-01-29", "2031-02-28"],
    ["2031-01-31", "2031-02-27"],
    ["2031-01-31", "2031-02-28"],
    ["2031-01-31", "2031-03-02"],
    ["2031-03-31", "2031-04-30"]
  ])("not %s to %s", (startsOn, endsOn) => {
    expect(isOneMonth(startsOn, endsOn)).toBe(false);
  });
});

describe("the whole run is held", () => {
  test.each([
    ["calculation_settings_missing", { settings: null }],
    ["no_one_to_pay", { employees: [] }],
    ["period_not_one_month", { period: { ...PERIOD, endsOn: "2031-04-14" } }]
  ] as const)("%s: no line", (code, overrides) => {
    const result = run(overrides as never);

    expect(codes(result)).toEqual([code]);
    expect(result.lines).toEqual([]);
  });

  test("without settings a person's own problem is still named", () => {
    const result = run({
      settings: null,
      employees: [employee({ compensations: [] })]
    });

    expect(codes(result)).toEqual([
      "calculation_settings_missing",
      "compensation_missing"
    ]);
  });

  test.each([
    ["rule_set_undeclared", set("a", { elementKind: null, elementCode: null })],
    ["rule_set_undeclared", set("a", { countsInGross: null })],
    [
      "rule_set_ended",
      set("a", {
        versions: [fixed("v", "1", { effectiveTo: "2031-03-31" })]
      })
    ],
    [
      "rule_changes_inside_period",
      set("a", {
        versions: [
          fixed("v1", "1"),
          fixed("v2", "2", { effectiveFrom: "2031-04-15" })
        ]
      })
    ],
    ["rule_set_retires_inside_period", set("a", { retiredFrom: "2031-04-30" })],
    [
      "rule_needs_base_on_earning",
      set("a", { versions: [percent("v", "0.1")] })
    ],
    [
      "rule_base_missing",
      set("a", {
        elementKind: "withholding",
        versions: [percent("v", "0.1")]
      })
    ],
    ["deduction_type_unusable", set("a", { elementKind: "deduction" })],
    [
      "contribution_month_ambiguous",
      set("a", {
        selectionBasis: "contribution_month",
        versions: [fixed("v", "1", { effectiveTo: "2031-04-30" })]
      })
    ]
  ] as const)("%s names the set and yields no line", (code, ruleSet) => {
    const period =
      code === "contribution_month_ambiguous"
        ? { ...PERIOD, payDate: "2031-05-02" }
        : PERIOD;
    const result = run({ sets: [ruleSet], period });

    expect(result.findings).toEqual([
      { code, employmentId: null, ruleSetId: "a" }
    ]);
    expect(result.lines).toEqual([]);
  });

  test("two sets with one element are not combined", () => {
    const result = run({
      sets: [
        set("a", { elementCode: "allowance" }),
        set("b", { elementCode: "allowance" })
      ]
    });

    expect(codes(result)).toEqual([
      "element_shared_by_sets",
      "element_shared_by_sets"
    ]);
    expect(result.lines).toEqual([]);
  });

  test("a set retired before the period, not yet started, or never published is left out", () => {
    const plan = planRules(
      [
        set("a", { retiredFrom: "2031-04-01" }),
        set("b", {
          versions: [fixed("v", "1", { effectiveFrom: "2031-05-01" })]
        }),
        set("c", { versions: [], elementKind: null })
      ],
      PERIOD
    );

    expect(plan).toEqual({ rules: [], findings: [] });
  });
});

describe("rules", () => {
  const sets = [
    set("c", {
      elementKind: "withholding",
      ruleBase: "taxable",
      versions: [percent("w", "0.1")]
    }),
    set("b", {
      elementKind: "employer_contribution",
      ruleBase: "gross",
      versions: [percent("x", "0.01")]
    }),
    set("a", { versions: [fixed("e", "100000")] }),
    set("d", {
      elementKind: "deduction",
      deductionTypeId: "t1",
      versions: [fixed("f", "5000")]
    })
  ];

  test("earnings come first and form the bases the flags say; the rest is computed from them", () => {
    const result = run({ sets });

    expect(result.findings).toEqual([]);
    expect(amounts(result)).toEqual([
      ["base_pay", "3000000.0000"],
      ["a", "100000.0000"],
      // 1% of gross 3100000; 10% of taxable 3000000 (the allowance is not in it).
      ["b", "31000.0000"],
      ["c", "300000.0000"],
      ["d", "5000.0000"]
    ]);
    expect(result.lines.at(-1)).toMatchObject({
      deductionTypeId: "t1",
      ruleVersionId: "f"
    });
  });

  test("base pay counts only where the tenant says", () => {
    const result = run({
      sets,
      settings: { ...SETTINGS, basePayCountsInTaxable: false }
    });

    expect(amounts(result)).toContainEqual(["c", "0.0000"]);
  });

  test.each([
    ["deduction_limit_exceeded", "1500001"],
    ["deductions_exceed_earnings", "3000001"]
  ])("%s holds the person", (code, amount) => {
    const result = run({
      sets: [
        set("d", {
          elementKind: "deduction",
          deductionTypeId: "t1",
          versions: [fixed("f", amount)]
        })
      ]
    });

    expect(codes(result)).toEqual([code as never]);
    expect(result.lines).toEqual([]);
  });

  test("a version that cannot be read holds the person and is not read as zero", () => {
    const result = run({
      sets: [
        set("a", {
          elementKind: "withholding",
          ruleBase: "gross",
          versions: [version("v", "percent", { rate: "ten percent" })]
        })
      ]
    });

    expect(codes(result)).toEqual(["rule_unreadable"]);
    expect(result.lines).toEqual([]);
  });

  test("the due date is the pay date", () => {
    const plan = planRules(
      [
        set("a", {
          selectionBasis: "due_date",
          versions: [
            fixed("old", "1"),
            fixed("new", "2", { effectiveFrom: "2031-04-28" })
          ]
        })
      ],
      PERIOD
    );

    expect(plan.rules.map(({ rule }) => rule.ruleVersionId)).toEqual(["new"]);
  });
});
