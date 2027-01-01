/**
 * Request bodies of the pay rule routes (Issue #958): each field has its refusals.
 * Every number and text is invented and belongs to no scheme of any country.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { BODY_SIZE_TIER_BYTES } from "../src/lib/security/request-body-limit";
import { readValidatedBody } from "../src/modules/hr-payroll/application/hr-payroll-route-support";
import {
  MAX_PAY_RULE_DECISION_REASON,
  MAX_PAY_RULE_RUN_DECISIONS,
  PAY_RULE_RUN_DECISIONS,
  validatePayCalculationSettings,
  validatePayRuleDraft,
  validatePayRuleEdit,
  validatePayRulePublication,
  validatePayRuleRetirement,
  validatePayRuleRetirementStep,
  validatePayRuleSet
} from "../src/modules/hr-payroll/domain/hr-payroll-pay-rule-validation";
import type { Validated } from "../src/modules/hr-payroll/domain/hr-payroll-validation";

const DRAFT = {
  calculationKind: "percent",
  parameters: { rate: "0.5", baseCap: "10" },
  baseRounding: { mode: "down", unit: "1" },
  resultRounding: { mode: "half_up", unit: "0.01" },
  effectiveFrom: "2099-01-01",
  effectiveTo: "2099-07-01",
  transitionNote: "Replaces the invented clause 0",
  citation: "Invented clause 1"
};
const RUN = "0B9A0C6E-1111-4111-8111-00000000000A";
const DECISION = {
  runId: RUN,
  decision: "no_correction",
  reason: "The invented clause changes nothing here"
};
const NOT_A_BODY = [null, undefined, "text", 5, true, []];
const WRONG_NOTES = [
  "",
  "ab",
  " text",
  "text ",
  "two\nlines",
  "a\u0000b c",
  "a\u2028b",
  "x".repeat(501),
  5,
  {}
];

/** The fields a body is refused for. */
function refused(result: Validated<unknown>): string[] {
  return result.valid ? [] : result.errors.map((error) => error.field);
}

describe("what a set says about the bases", () => {
  const set = {
    code: "sample-pay",
    selectionBasis: "work_period",
    elementCode: "sample-pay"
  };
  const earning = {
    ...set,
    elementKind: "earning",
    countsInGross: true,
    countsInTaxable: false
  };

  test("an earning states both flags and no base; no flag has a default", () => {
    expect(validatePayRuleSet(earning)).toEqual({
      valid: true,
      value: { ...earning, ruleBase: null }
    } as never);

    for (const field of ["countsInGross", "countsInTaxable"]) {
      for (const flag of [undefined, null, "true", 1]) {
        expect(
          refused(validatePayRuleSet({ ...earning, [field]: flag }))
        ).toEqual([field]);
      }
    }
    expect(
      refused(validatePayRuleSet({ ...earning, ruleBase: "gross" }))
    ).toEqual(["ruleBase"]);
  });

  test("another set states no flag and may name one of the two bases", () => {
    const other = { ...set, elementKind: "withholding" };

    for (const ruleBase of ["gross", "taxable", null, undefined]) {
      expect(refused(validatePayRuleSet({ ...other, ruleBase }))).toEqual([]);
    }
    for (const ruleBase of ["", "net", 5]) {
      expect(refused(validatePayRuleSet({ ...other, ruleBase }))).toEqual([
        "ruleBase"
      ]);
    }
    for (const field of ["countsInGross", "countsInTaxable"]) {
      expect(refused(validatePayRuleSet({ ...other, [field]: false }))).toEqual(
        [field]
      );
    }
  });
});

describe("the calculation settings and a retirement", () => {
  const settings = {
    basePayCountsInGross: true,
    basePayCountsInTaxable: false,
    prorationRoundingUnit: "0.01"
  };
  const retirement = { retiredFrom: "2099-01-01", reasonCode: "replaced" };

  test("every setting is stated, and the unit is above zero", () => {
    expect(validatePayCalculationSettings(settings)).toEqual({
      valid: true,
      value: settings
    } as never);

    for (const raw of NOT_A_BODY) {
      expect(refused(validatePayCalculationSettings(raw))).toContain("body");
    }
    for (const prorationRoundingUnit of [
      "0",
      "-1",
      "0.00001",
      "NaN",
      1,
      null,
      undefined
    ]) {
      expect(
        refused(
          validatePayCalculationSettings({
            ...settings,
            prorationRoundingUnit
          })
        )
      ).toEqual(["prorationRoundingUnit"]);
    }
    expect(
      refused(
        validatePayCalculationSettings({
          ...settings,
          basePayCountsInGross: "yes"
        })
      )
    ).toEqual(["basePayCountsInGross"]);
    expect(
      refused(validatePayCalculationSettings({ ...settings, extra: 1 }))
    ).toHaveLength(1);
  });

  test("a retirement states a date and a reason code; a decision names the proposal", () => {
    expect(validatePayRuleRetirement(retirement)).toEqual({
      valid: true,
      value: retirement
    } as never);

    for (const retiredFrom of ["", "2099-02-30", "tomorrow", null]) {
      expect(
        refused(validatePayRuleRetirement({ ...retirement, retiredFrom }))
      ).toEqual(["retiredFrom"]);
    }
    for (const reasonCode of ["", "Free text reason", null]) {
      expect(
        refused(validatePayRuleRetirement({ ...retirement, reasonCode }))
      ).toEqual(["reasonCode"]);
    }
    for (const retirementId of ["", "nope", null]) {
      expect(refused(validatePayRuleRetirementStep({ retirementId }))).toEqual([
        "retirementId"
      ]);
    }
  });
});

describe("a pay rule set", () => {
  test("is a code, a selection basis and an element, and nothing else", () => {
    const value = {
      code: "sample-levy",
      selectionBasis: "work_period",
      elementKind: "withholding",
      elementCode: "sample-levy",
      countsInGross: null,
      countsInTaxable: null,
      ruleBase: "gross"
    };

    expect(validatePayRuleSet(value)).toEqual({ valid: true, value } as never);

    for (const raw of NOT_A_BODY) {
      expect(refused(validatePayRuleSet(raw))).toContain("body");
    }
    for (const code of ["", "Sample", "1st", "x".repeat(41), "a b", null, 5]) {
      expect(refused(validatePayRuleSet({ ...value, code }))).toEqual(["code"]);
    }
    for (const selectionBasis of ["", "pay_date", null, 5]) {
      expect(refused(validatePayRuleSet({ ...value, selectionBasis }))).toEqual(
        ["selectionBasis"]
      );
    }
    for (const elementKind of ["deduction", "employer_contribution"]) {
      expect(refused(validatePayRuleSet({ ...value, elementKind }))).toEqual(
        []
      );
    }
    for (const elementKind of ["recovery", "", null, undefined]) {
      expect(refused(validatePayRuleSet({ ...value, elementKind }))).toEqual([
        "elementKind"
      ]);
    }
    for (const elementCode of [
      "base_pay",
      "",
      "Levy",
      "x".repeat(41),
      "a b",
      null,
      5
    ]) {
      expect(refused(validatePayRuleSet({ ...value, elementCode }))).toEqual([
        "elementCode"
      ]);
    }
    expect(
      refused(validatePayRuleSet({ ...value, createdBy: "somebody" }))
    ).toEqual(["createdBy"]);
  });
});

describe("a draft", () => {
  test("is stored in the form the engine reads, an omitted part as null", () => {
    const {
      baseRounding: _base,
      effectiveTo: _to,
      transitionNote: _note,
      ...least
    } = DRAFT;

    expect(validatePayRuleDraft(least)).toEqual({
      valid: true,
      value: {
        kind: "percent",
        parameters: {
          rate: "0.5",
          baseFloor: null,
          baseCap: "10",
          resultFloor: null,
          resultCap: null
        },
        baseRounding: null,
        resultRounding: { mode: "half_up", unit: "0.01" },
        effectiveFrom: "2099-01-01",
        effectiveTo: null,
        transitionNote: null,
        citation: "Invented clause 1"
      }
    });
    expect(validatePayRuleDraft(DRAFT)).toMatchObject({
      valid: true,
      value: {
        baseRounding: DRAFT.baseRounding,
        effectiveTo: DRAFT.effectiveTo,
        transitionNote: DRAFT.transitionNote
      }
    });
  });

  test.each([
    ["body", { status: "published" }, "status"],
    ["body", { revision: 1 }, "revision"],
    ["body", { publishedBy: RUN }, "publishedBy"],
    ["kind", { calculationKind: "expression" }, "calculationKind"],
    ["unknown parameter", { parameters: { rate: "0.5", x: 1 } }, "parameters"],
    ["rate as a number", { parameters: { rate: 0.5 } }, "rate"],
    ["base rounding", { baseRounding: { mode: "down" } }, "baseRounding"],
    [
      "rounding mode",
      { resultRounding: { mode: "x", unit: "1" } },
      "resultRounding"
    ],
    [
      "rounding unit zero",
      { resultRounding: { mode: "down", unit: "0" } },
      "resultRounding"
    ],
    [
      "rounding unit number",
      { resultRounding: { mode: "down", unit: 1 } },
      "resultRounding"
    ],
    [
      "unknown rounding key",
      { resultRounding: { mode: "down", unit: "1", x: 1 } },
      "resultRounding"
    ],
    ["no rounding", { resultRounding: null }, "resultRounding"],
    ["start", { effectiveFrom: "2099-02-30" }, "effectiveFrom"],
    ["end", { effectiveTo: "tomorrow" }, "effectiveTo"],
    ["end on the start", { effectiveTo: "2099-01-01" }, "effectiveTo"]
  ])("is refused for its %s", (_name, change, field) => {
    expect(refused(validatePayRuleDraft({ ...DRAFT, ...change }))).toEqual([
      field
    ]);
  });

  test("a citation is required, a note is optional, both are one short line", () => {
    for (const text of WRONG_NOTES) {
      expect(
        refused(validatePayRuleDraft({ ...DRAFT, citation: text }))
      ).toEqual(["citation"]);
      expect(
        refused(validatePayRuleDraft({ ...DRAFT, transitionNote: text }))
      ).toEqual(["transitionNote"]);
    }
    expect(refused(validatePayRuleDraft({ ...DRAFT, citation: null }))).toEqual(
      ["citation"]
    );
  });

  test("an edit is a whole draft and the revision that was read", () => {
    expect(validatePayRuleEdit({ revision: 3, ...DRAFT })).toMatchObject({
      valid: true,
      value: { revision: 3, draft: { kind: "percent" } }
    });

    for (const revision of [undefined, null, 0, -1, 1.5, "3", 2 ** 31]) {
      expect(refused(validatePayRuleEdit({ ...DRAFT, revision }))).toEqual([
        "revision"
      ]);
    }
    for (const raw of NOT_A_BODY) {
      expect(refused(validatePayRuleEdit(raw))).toContain("body");
    }
  });
});

describe("a publication", () => {
  test("names the revision and one decision per run", () => {
    expect(validatePayRulePublication({ revision: 1, decisions: [] })).toEqual({
      valid: true,
      value: { revision: 1, decisions: [] }
    });
    expect(
      validatePayRulePublication({ revision: 2, decisions: [DECISION] })
    ).toEqual({
      valid: true,
      value: {
        revision: 2,
        decisions: [
          {
            runId: RUN.toLowerCase(),
            decision: "no_correction",
            reason: DECISION.reason
          }
        ]
      }
    });
  });

  test.each([
    ["no list", { decisions: undefined }, "decisions"],
    ["an object", { decisions: {} }, "decisions"],
    [
      "too many",
      {
        decisions: Array.from(
          { length: MAX_PAY_RULE_RUN_DECISIONS + 1 },
          () => DECISION
        )
      },
      "decisions"
    ],
    [
      "a run named twice, in another spelling",
      { decisions: [DECISION, { ...DECISION, runId: RUN.toLowerCase() }] },
      "decisions"
    ],
    ["no revision", { revision: null }, "revision"],
    ["an unknown key", { publishedBy: RUN }, "publishedBy"],
    ["a run id", { decisions: [{ ...DECISION, runId: "run" }] }, "runId"],
    [
      "a decision",
      { decisions: [{ ...DECISION, decision: "later" }] },
      "decision"
    ],
    ["a stamp", { decisions: [{ ...DECISION, decidedBy: RUN }] }, "decidedBy"],
    ["an entry", { decisions: [{ ...DECISION, reason: null }] }, "reason"]
  ])("is refused for %s", (_name, change, field) => {
    expect(
      refused(
        validatePayRulePublication({ revision: 1, decisions: [], ...change })
      )
    ).toEqual([field]);
  });

  test("a reason is one short line", () => {
    for (const reason of WRONG_NOTES) {
      expect(
        refused(
          validatePayRulePublication({
            revision: 1,
            decisions: [{ ...DECISION, reason }]
          })
        )
      ).toEqual(["reason"]);
    }
  });

  test("a reason is shorter than a citation", () => {
    const withReason = (length: number) =>
      validatePayRulePublication({
        revision: 1,
        decisions: [{ ...DECISION, reason: "x".repeat(length) }]
      });

    expect(refused(withReason(250))).toEqual([]);
    expect(refused(withReason(251))).toEqual(["reason"]);
  });

  test("the largest body in a two-byte script fits the body limit", async () => {
    const decisions = Array.from(
      { length: MAX_PAY_RULE_RUN_DECISIONS },
      () => ({
        runId: crypto.randomUUID(),
        decision: "correct_by_reversal",
        reason: "\u0436".repeat(MAX_PAY_RULE_DECISION_REASON)
      })
    );
    const body = { revision: 2_147_483_647, decisions };
    // Indented, as a client may send it.
    const text = JSON.stringify(body, null, 1);
    const read = await readValidatedBody(
      new Request("https://example.test/", { method: "POST", body: text }),
      validatePayRulePublication
    );

    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(
      BODY_SIZE_TIER_BYTES.default
    );
    expect(read).toEqual(body as never);
  });

  test("the decisions and the length of a reason are those of the database", () => {
    const sql = readFileSync(
      `${import.meta.dir}/../sql/1381_awcms_hr_payroll_rule_publication.sql`,
      "utf8"
    );

    expect(sql).toContain(
      `CHECK (correction_decision IN (${PAY_RULE_RUN_DECISIONS.map((name) => `'${name}'`).join(", ")}))`
    );
    expect(sql).toContain(
      `char_length(correction_reason) BETWEEN 3 AND ${MAX_PAY_RULE_DECISION_REASON}`
    );
  });
});
