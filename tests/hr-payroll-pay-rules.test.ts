/**
 * The pay rule engine on a neutral fixture (Issue #958): effective dating,
 * rounding, traceability, failing closed, and the gate that keeps every rule of
 * a real jurisdiction out of this repository. No database.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

import {
  evaluatePayRule,
  parsePayRuleTerms,
  PayRuleEvaluationError,
  PayRuleSelectionError,
  selectPayRuleVersion,
  type PayRuleDates,
  type PayRuleInput,
  type PayRuleVersion
} from "../src/modules/hr-payroll/domain/hr-payroll-pay-rules";
import {
  SAMPLE_BRACKETS,
  SAMPLE_LEVY_2099,
  SAMPLE_LEVY_2099_APRIL,
  SAMPLE_LOOKUP
} from "./fixtures/neutral-pay-rule-profile";

const LEVY = [SAMPLE_LEVY_2099, SAMPLE_LEVY_2099_APRIL];

const period = (startsOn: string, endsOn: string) =>
  ({ basis: "work_period", startsOn, endsOn }) as const;

function failure(version: PayRuleVersion, input: PayRuleInput) {
  try {
    evaluatePayRule(version, input);
  } catch (error) {
    if (error instanceof PayRuleEvaluationError) {
      return { code: error.code, message: error.message };
    }
    throw error;
  }

  throw new Error("expected a refusal");
}

describe("which version applies", () => {
  test("the date of the basis picks it, and the result names the version", () => {
    const march = selectPayRuleVersion(LEVY, {
      basis: "due_date",
      dueDate: "2099-03-31"
    });
    const april = selectPayRuleVersion(LEVY, {
      basis: "due_date",
      dueDate: "2099-04-01"
    });

    expect(march).toEqual({ outcome: "ok", version: SAMPLE_LEVY_2099 });
    expect(april).toEqual({ outcome: "ok", version: SAMPLE_LEVY_2099_APRIL });
    expect(evaluatePayRule(SAMPLE_LEVY_2099, { base: "2000" })).toEqual({
      ruleVersionId: "sample-levy-v1",
      amount: "200.0000",
      appliedBase: "2000.0000"
    });
  });

  test("a work period and a contribution month take one version for every day", () => {
    expect(
      selectPayRuleVersion(LEVY, period("2099-03-01", "2099-03-31"))
    ).toEqual({ outcome: "ok", version: SAMPLE_LEVY_2099 });
    expect(
      selectPayRuleVersion(LEVY, {
        basis: "contribution_month",
        month: "2099-04"
      })
    ).toEqual({ outcome: "ok", version: SAMPLE_LEVY_2099_APRIL });
    expect(
      selectPayRuleVersion(LEVY, period("2099-03-16", "2099-04-15"))
    ).toEqual({ outcome: "changes_inside_period" });
  });

  test("a period or a date without a version stops", () => {
    expect(
      selectPayRuleVersion(LEVY, { basis: "due_date", dueDate: "2098-12-31" })
    ).toEqual({ outcome: "no_version" });
    expect(
      selectPayRuleVersion([], period("2099-01-01", "2099-01-31"))
    ).toEqual({ outcome: "no_version" });
  });

  test("a draft is never selected", () => {
    const draft = {
      ...SAMPLE_LEVY_2099,
      status: "draft" as const,
      publishedAt: null
    };

    expect(
      selectPayRuleVersion([draft], {
        basis: "due_date",
        dueDate: "2099-02-01"
      })
    ).toEqual({ outcome: "no_version" });
  });

  test("of two versions with one start the one published last wins, in any order", () => {
    const correction: PayRuleVersion = {
      ...SAMPLE_LEVY_2099,
      id: "correction",
      publishedAt: "2098-12-01T00:00:00.000001Z"
    };

    for (const versions of [
      [SAMPLE_LEVY_2099, correction],
      [correction, SAMPLE_LEVY_2099]
    ]) {
      expect(
        selectPayRuleVersion(versions, {
          basis: "due_date",
          dueDate: "2099-01-01"
        })
      ).toEqual({ outcome: "ok", version: correction });
    }
  });

  test("an ended version leaves nothing in force: the earlier one does not return", () => {
    const temporary: PayRuleVersion = {
      ...SAMPLE_LEVY_2099_APRIL,
      effectiveTo: "2099-07-01"
    };
    const versions = [SAMPLE_LEVY_2099, temporary];

    expect(
      selectPayRuleVersion(versions, {
        basis: "due_date",
        dueDate: "2099-06-30"
      })
    ).toEqual({ outcome: "ok", version: temporary });
    expect(
      selectPayRuleVersion(versions, {
        basis: "due_date",
        dueDate: "2099-07-01"
      })
    ).toEqual({ outcome: "no_version" });
    expect(
      selectPayRuleVersion(versions, period("2099-06-16", "2099-07-15"))
    ).toEqual({ outcome: "changes_inside_period" });
    // Starts and ends between the two ends of the period.
    expect(
      selectPayRuleVersion([temporary], period("2099-03-01", "2099-07-31"))
    ).toEqual({ outcome: "changes_inside_period" });
  });
});

describe("what selection refuses to compare", () => {
  const refusal = (versions: unknown[], dates: unknown) => {
    try {
      selectPayRuleVersion(versions as PayRuleVersion[], dates as PayRuleDates);
    } catch (error) {
      if (error instanceof PayRuleSelectionError) return error.code;
      throw error;
    }

    return "accepted";
  };

  test.each([
    ["a day that does not exist", { basis: "due_date", dueDate: "2099-02-30" }],
    ["a date without zeros", { basis: "due_date", dueDate: "2099-4-1" }],
    ["a date with a time", { basis: "due_date", dueDate: "2099-04-01T00:00" }],
    ["a Date", { basis: "due_date", dueDate: new Date("2099-04-01") }],
    ["no date", { basis: "due_date" }],
    [
      "a start after the end",
      { basis: "work_period", startsOn: "2099-02-02", endsOn: "2099-02-01" }
    ],
    ["month 13", { basis: "contribution_month", month: "2099-13" }],
    ["month 0", { basis: "contribution_month", month: "2099-00" }],
    ["a short month", { basis: "contribution_month", month: "2099-4" }],
    ["a day for a month", { basis: "contribution_month", month: "2099-04-01" }],
    ["an unknown basis", { basis: "pay_date", dueDate: "2099-04-01" }]
  ])("%s", (_name, dates) => {
    expect(refusal(LEVY, dates)).toBe("DATES_INVALID");
  });

  test.each([
    ["a Date as start", { effectiveFrom: new Date("2099-01-01") }],
    ["a start that is no date", { effectiveFrom: "2099-1-1" }],
    ["an end that is no date", { effectiveTo: "2099-13-01" }],
    ["a Date as publication", { publishedAt: new Date("2098-12-01") }],
    ["no publication time", { publishedAt: null }],
    ["milliseconds only", { publishedAt: "2098-12-01T00:00:00.000Z" }],
    ["an offset", { publishedAt: "2098-12-01T07:00:00.000000+07:00" }],
    ["hour 24", { publishedAt: "2098-12-01T24:00:00.000000Z" }]
  ])("%s", (_name, change) => {
    expect(
      refusal([{ ...SAMPLE_LEVY_2099, ...change }], {
        basis: "due_date",
        dueDate: "2099-02-01"
      })
    ).toBe("VERSIONS_INVALID");
  });

  test("one start and one publication time have no order", () => {
    expect(
      refusal([SAMPLE_LEVY_2099, { ...SAMPLE_LEVY_2099, id: "twin" }], {
        basis: "due_date",
        dueDate: "2099-02-01"
      })
    ).toBe("VERSIONS_INVALID");
  });
});

describe("terms as stored", () => {
  const stored = (change: object) =>
    ({ ...SAMPLE_LEVY_2099, ...change }) as unknown as PayRuleVersion;

  test("omitted bounds and limits read as none", () => {
    expect(
      evaluatePayRule(stored({ parameters: { rate: "0.1" } }), {
        base: "90000"
      }).amount
    ).toBe("9000.0000");
    expect(
      evaluatePayRule(
        stored({
          kind: "progressive_bracket",
          parameters: { tiers: [{ upTo: "10", rate: "0" }, { rate: "0.5" }] }
        }),
        { base: "30" }
      ).amount
    ).toBe("10.0000");
    expect(
      evaluatePayRule(
        stored({
          kind: "lookup",
          parameters: { rows: [{ category: "a", rate: "0.5" }] }
        }),
        { base: "30", category: "a" }
      ).amount
    ).toBe("15.0000");
  });

  test("numbers in place of decimal strings are refused", () => {
    expect(
      failure(SAMPLE_LEVY_2099, { base: 2000 as unknown as string }).code
    ).toBe("BASE_INVALID");

    for (const change of [
      { resultRounding: { mode: "down", unit: 1 } },
      { baseRounding: { mode: "down", unit: 1 } },
      { resultRounding: undefined }
    ]) {
      expect(failure(stored(change), { base: "2000" }).code).toBe(
        "RULE_INVALID"
      );
    }
  });
});

describe("amounts", () => {
  test("the base is bounded before the percentage", () => {
    expect(evaluatePayRule(SAMPLE_LEVY_2099, { base: "1" }).amount).toBe(
      "100.0000"
    );
    expect(evaluatePayRule(SAMPLE_LEVY_2099, { base: "90000" }).amount).toBe(
      "5000.0000"
    );
  });

  test("the intermediate base is rounded, then each tier takes its part", () => {
    expect(evaluatePayRule(SAMPLE_BRACKETS, { base: "25999.9999" })).toEqual({
      ruleVersionId: "sample-brackets-v1",
      amount: "2250.0000",
      appliedBase: "25000.0000"
    });
    expect(evaluatePayRule(SAMPLE_BRACKETS, { base: "0" }).amount).toBe(
      "0.0000"
    );
  });

  test("a lookup takes the row of the category and the base", () => {
    const amount = (category: string, base: string) =>
      evaluatePayRule(SAMPLE_LOOKUP, { category, base }).amount;

    expect(amount("a", "1000")).toBe("10.0000");
    expect(amount("a", "2000")).toBe("40.0000");
    expect(amount("b", "3")).toBe("2.0000");
  });

  test("a fixed amount needs no base", () => {
    expect(
      evaluatePayRule(
        { ...SAMPLE_LEVY_2099, kind: "fixed", parameters: { amount: "7.5" } },
        {}
      )
    ).toMatchObject({ amount: "8.0000", appliedBase: null });
  });

  test.each([
    ["half_up", "2.5", "3.0000"],
    ["half_even", "2.5", "2.0000"],
    ["half_even", "3.5", "4.0000"],
    ["down", "2.9999", "2.0000"],
    ["up", "2.0001", "3.0000"]
  ] as const)("rounding %s of %s is %s", (mode, amount, expected) => {
    expect(
      evaluatePayRule(
        {
          ...SAMPLE_LEVY_2099,
          kind: "fixed",
          parameters: { amount },
          resultRounding: { mode, unit: "1" }
        },
        {}
      ).amount
    ).toBe(expected);
  });

  test("refusals carry a code and never the base", () => {
    const canary = "987654321.4321";
    const refusals = [
      failure(SAMPLE_LOOKUP, { category: "zz", base: canary }),
      failure(SAMPLE_LEVY_2099, { base: `${canary}9` }),
      failure(
        { ...SAMPLE_LEVY_2099, resultRounding: { mode: "up", unit: "0" } },
        { base: canary }
      )
    ];

    expect(refusals.map((refusal) => refusal.code)).toEqual([
      "CATEGORY_UNKNOWN",
      "BASE_INVALID",
      "RULE_INVALID"
    ]);
    expect(JSON.stringify(refusals)).not.toContain("987654321");
    expect(failure(SAMPLE_LEVY_2099, {}).code).toBe("BASE_REQUIRED");
  });
});

describe("terms", () => {
  test.each([
    ["an unknown kind", "formula", { expression: "base * 2" }],
    ["an unknown key", "fixed", { amount: "1", expression: "1+1" }],
    ["a JSON number", "fixed", { amount: 1 }],
    [
      "a cap below its floor",
      "percent",
      { rate: "0.1", baseFloor: "2", baseCap: "1" }
    ],
    [
      "tiers that do not rise",
      "progressive_bracket",
      {
        tiers: [
          { upTo: "5", rate: "0" },
          { upTo: "5", rate: "0" },
          { upTo: null, rate: "0" }
        ]
      }
    ],
    [
      "a closed last tier",
      "progressive_bracket",
      { tiers: [{ upTo: "5", rate: "0" }] }
    ],
    ["no rows", "lookup", { rows: [] }]
  ])("%s is refused", (_name, kind, parameters) => {
    expect(parsePayRuleTerms(kind, parameters).valid).toBe(false);
  });

  test("the fixture profile is accepted", () => {
    for (const version of [...LEVY, SAMPLE_BRACKETS, SAMPLE_LOOKUP]) {
      expect(parsePayRuleTerms(version.kind, version.parameters).valid).toBe(
        true
      );
    }
  });
});

describe("no rule of a jurisdiction is shipped", () => {
  const ROOT = `${import.meta.dir}/..`;
  const files = [
    "src/modules/hr-payroll/domain/hr-payroll-pay-rules.ts",
    "sql/1240_awcms_hr_pay_rules_schema.sql",
    "sql/1350_awcms_hr_payroll_line_rule_version.sql",
    "sql/1351_awcms_hr_payroll_run_figures_rule_version.sql",
    "sql/1380_awcms_hr_pay_rule_permissions.sql",
    "sql/1381_awcms_hr_payroll_rule_publication.sql",
    "sql/1510_awcms_hr_pay_calculation_declarations.sql",
    "sql/1511_awcms_hr_pay_rule_retire_permission.sql",
    "src/modules/hr-payroll/application/hr-payroll-pay-calculation-store.ts",
    "src/modules/hr-payroll/domain/hr-payroll-pay-rule-validation.ts",
    "src/modules/hr-payroll/application/hr-payroll-pay-rule-store.ts"
  ];

  test("the engine and its schema name no scheme, tax or regulation", () => {
    for (const file of files) {
      expect({
        file,
        found: readFileSync(`${ROOT}/${file}`, "utf8").match(
          /\b(?:bpjs|pph|ptkp|pmk|jht|jkk|jkm|thr|indonesia\w*|rupiah|idr)\b|\b(?:UU|PP|PMK)\s*\d+\/\d{4}/gi
        )
      }).toEqual({ file, found: null });
    }
  });

  test("no migration writes a rule", () => {
    for (const file of readdirSync(`${ROOT}/sql`)) {
      expect({
        file,
        seeds: /INSERT\s+INTO\s+(?:public\.)?awcms_hr_pay_rule_/i.test(
          readFileSync(`${ROOT}/sql/${file}`, "utf8")
        )
      }).toEqual({ file, seeds: false });
    }
  });
});
