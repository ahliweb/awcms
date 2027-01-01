/**
 * Request bodies of the pay rule routes (Issue #958; `docs/awcms/hr-payroll.md`
 * section 7.3). Pure: no database, no clock. Every object is an allow-list, and the
 * terms are read by the engine that will evaluate them (`parsePayRuleTerms`), so
 * nothing is stored that it cannot read.
 */
import {
  isPayRuleRounding,
  parsePayRuleTerms,
  PAY_RULE_BASES,
  PAY_RULE_ELEMENT_KINDS,
  PAY_RULE_RESERVED_ELEMENT_CODE,
  PAY_RULE_ROUNDING_MODES,
  PAY_RULE_SELECTION_BASES,
  type PayRuleBase,
  type PayRuleElementKind,
  type PayRuleRounding,
  type PayRuleSelectionBasis,
  type PayRuleTerms
} from "./hr-payroll-pay-rules";
import {
  asBody,
  dateText,
  finish,
  NOT_ONE_LINE,
  REASON_CODE_PATTERN,
  text,
  UUID_PATTERN,
  type Body,
  type Validated,
  type ValidationError
} from "./hr-payroll-validation";

/**
 * Most decisions one publication carries. A version that affects more finalized
 * runs cannot be published: it needs a later start.
 */
export const MAX_PAY_RULE_RUN_DECISIONS = 200;

/**
 * Longest reason of a decision, in characters. Shorter than a citation, so that the
 * most decisions with the longest reasons in a two-byte script fit the body limit of
 * the API (128 KiB).
 */
export const MAX_PAY_RULE_DECISION_REASON = 250;

/** Longest citation and transition note, in characters. */
const MAX_NOTE = 500;

export const PAY_RULE_RUN_DECISIONS = [
  "no_correction",
  "correct_by_reversal"
] as const;
export type PayRuleRunDecisionKind = (typeof PAY_RULE_RUN_DECISIONS)[number];

export type PayRuleSetInput = {
  code: string;
  selectionBasis: PayRuleSelectionBasis;
  /** The kind and the code of the run line that the set produces. */
  elementKind: PayRuleElementKind;
  elementCode: string;
  /** Of an `earning` set: whether its line counts in the base. `null` otherwise. */
  countsInGross: boolean | null;
  countsInTaxable: boolean | null;
  /** Of another set: the base its rules are computed from, or `null`. */
  ruleBase: PayRuleBase | null;
};

export type PayCalculationSettingsInput = {
  basePayCountsInGross: boolean;
  basePayCountsInTaxable: boolean;
  /** A prorated base pay is rounded half up to a multiple of this. */
  prorationRoundingUnit: string;
};

export type PayRuleRetirementInput = {
  /** The first day on which the set no longer applies. */
  retiredFrom: string;
  reasonCode: string;
};

export type PayRuleRetirementStepInput = {
  /** The proposal that was read. */
  retirementId: string;
};

export type PayRuleDraftInput = PayRuleTerms & {
  baseRounding: PayRuleRounding | null;
  resultRounding: PayRuleRounding;
  effectiveFrom: string;
  /** EXCLUSIVE; `null` has no end. */
  effectiveTo: string | null;
  transitionNote: string | null;
  citation: string;
};

/** An edit replaces all terms and names the revision that was read. */
export type PayRuleEditInput = { revision: number; draft: PayRuleDraftInput };

export type PayRuleRunDecision = {
  runId: string;
  decision: PayRuleRunDecisionKind;
  reason: string;
};

export type PayRulePublicationInput = {
  revision: number;
  decisions: PayRuleRunDecision[];
};

const DRAFT_KEYS = [
  "calculationKind",
  "parameters",
  "baseRounding",
  "resultRounding",
  "effectiveFrom",
  "effectiveTo",
  "transitionNote",
  "citation"
] as const;

/** Mirrors the CHECKs of `sql/1240` and `sql/1381`. */
function isNote(value: string, longest = MAX_NOTE): boolean {
  const length = [...value].length;

  return (
    length >= 3 &&
    length <= longest &&
    value === value.trim() &&
    !NOT_ONE_LINE.test(value)
  );
}

const noteOf = (longest: number) =>
  `must be 3 to ${longest} characters on one line, without spaces at the ends.`;
const NOTE = noteOf(MAX_NOTE);

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function booleanOf(
  body: Body,
  field: string,
  errors: ValidationError[]
): boolean {
  const value = body[field];

  if (typeof value === "boolean") return value;

  errors.push({ field, message: `${field} must be true or false.` });

  return false;
}

function revisionOf(body: Body, errors: ValidationError[]): number {
  const value = body.revision;

  // The upper end is that of the integer column.
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 2_147_483_647
  ) {
    return value;
  }

  errors.push({
    field: "revision",
    message: "revision must be the whole number the draft was read with."
  });

  return 0;
}

function roundingOf(
  body: Body,
  field: "baseRounding" | "resultRounding",
  errors: ValidationError[]
): PayRuleRounding {
  const value = body[field];

  if (isPayRuleRounding(value) && Object.keys(value).length === 2) {
    return { mode: value.mode, unit: value.unit };
  }

  errors.push({
    field,
    message: `${field} must be an object of mode (${PAY_RULE_ROUNDING_MODES.join(", ")}) and unit, a decimal string above zero with at most 4 decimals.`
  });

  return { mode: "down", unit: "1" };
}

export function validatePayRuleSet(raw: unknown): Validated<PayRuleSetInput> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    [
      "code",
      "selectionBasis",
      "elementKind",
      "elementCode",
      "countsInGross",
      "countsInTaxable",
      "ruleBase"
    ],
    errors
  );
  const earning = body.elementKind === "earning";
  // Both flags belong to an earning and to nothing else; there is no default.
  const flag = (field: "countsInGross" | "countsInTaxable"): boolean | null => {
    if (earning) return booleanOf(body, field, errors);

    if (!isAbsent(body[field])) {
      errors.push({
        field,
        message: `${field} is stated for an earning set only.`
      });
    }

    return null;
  };
  let ruleBase: PayRuleBase | null = null;

  if (!isAbsent(body.ruleBase)) {
    if (earning) {
      errors.push({
        field: "ruleBase",
        message:
          "ruleBase is not stated for an earning set: the earnings form the bases."
      });
    } else {
      ruleBase = text(
        body,
        "ruleBase",
        (value) => (PAY_RULE_BASES as readonly string[]).includes(value),
        `must be one of ${PAY_RULE_BASES.join(", ")}.`,
        errors
      ) as PayRuleBase;
    }
  }

  return finish(errors, {
    code: text(
      body,
      "code",
      (value) => REASON_CODE_PATTERN.test(value),
      "must be a code of at most 40 characters: lower-case letters, digits, '_', '.' or '-', starting with a letter.",
      errors
    ),
    selectionBasis: text(
      body,
      "selectionBasis",
      (value) =>
        (PAY_RULE_SELECTION_BASES as readonly string[]).includes(value),
      `must be one of ${PAY_RULE_SELECTION_BASES.join(", ")}.`,
      errors
    ) as PayRuleSelectionBasis,
    elementKind: text(
      body,
      "elementKind",
      (value) => (PAY_RULE_ELEMENT_KINDS as readonly string[]).includes(value),
      `must be one of ${PAY_RULE_ELEMENT_KINDS.join(", ")}.`,
      errors
    ) as PayRuleElementKind,
    elementCode: text(
      body,
      "elementCode",
      (value) =>
        REASON_CODE_PATTERN.test(value) &&
        value !== PAY_RULE_RESERVED_ELEMENT_CODE,
      `must be a code of at most 40 characters: lower-case letters, digits, '_', '.' or '-', starting with a letter. '${PAY_RULE_RESERVED_ELEMENT_CODE}' is reserved.`,
      errors
    ),
    countsInGross: flag("countsInGross"),
    countsInTaxable: flag("countsInTaxable"),
    ruleBase
  });
}

export function validatePayCalculationSettings(
  raw: unknown
): Validated<PayCalculationSettingsInput> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    ["basePayCountsInGross", "basePayCountsInTaxable", "prorationRoundingUnit"],
    errors
  );
  const unit = body.prorationRoundingUnit;

  if (!isPayRuleRounding({ mode: "half_up", unit })) {
    errors.push({
      field: "prorationRoundingUnit",
      message:
        "prorationRoundingUnit must be a decimal string above zero with at most 4 decimals."
    });
  }

  return finish(errors, {
    basePayCountsInGross: booleanOf(body, "basePayCountsInGross", errors),
    basePayCountsInTaxable: booleanOf(body, "basePayCountsInTaxable", errors),
    prorationRoundingUnit: typeof unit === "string" ? unit : ""
  });
}

export function validatePayRuleRetirement(
  raw: unknown
): Validated<PayRuleRetirementInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["retiredFrom", "reasonCode"], errors);

  return finish(errors, {
    retiredFrom: dateText(body, "retiredFrom", errors),
    reasonCode: text(
      body,
      "reasonCode",
      (value) => REASON_CODE_PATTERN.test(value),
      "must be a code of at most 40 characters: lower-case letters, digits, '_', '.' or '-', starting with a letter.",
      errors
    )
  });
}

export function validatePayRuleRetirementStep(
  raw: unknown
): Validated<PayRuleRetirementStepInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["retirementId"], errors);

  return finish(errors, {
    retirementId: text(
      body,
      "retirementId",
      (value) => UUID_PATTERN.test(value),
      "must be a UUID.",
      errors
    ).toLowerCase()
  });
}

function draftOf(body: Body, errors: ValidationError[]): PayRuleDraftInput {
  const parsed = parsePayRuleTerms(body.calculationKind, body.parameters);
  const effectiveFrom = dateText(body, "effectiveFrom", errors);
  const effectiveTo = isAbsent(body.effectiveTo)
    ? null
    : dateText(body, "effectiveTo", errors);

  if (!parsed.valid) errors.push(...parsed.errors);

  if (effectiveFrom && effectiveTo && effectiveTo <= effectiveFrom) {
    errors.push({
      field: "effectiveTo",
      message:
        "effectiveTo is the first day without the rule and must be after effectiveFrom."
    });
  }

  return {
    ...(parsed.valid
      ? parsed.terms
      : { kind: "fixed", parameters: { amount: "0" } }),
    baseRounding: isAbsent(body.baseRounding)
      ? null
      : roundingOf(body, "baseRounding", errors),
    resultRounding: roundingOf(body, "resultRounding", errors),
    effectiveFrom,
    effectiveTo,
    transitionNote: isAbsent(body.transitionNote)
      ? null
      : text(body, "transitionNote", (value) => isNote(value), NOTE, errors),
    citation: text(
      body,
      "citation",
      (value) => isNote(value),
      `${NOTE} Name the provision or the agreement, never a person.`,
      errors
    )
  };
}

export function validatePayRuleDraft(
  raw: unknown
): Validated<PayRuleDraftInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, DRAFT_KEYS, errors);

  return finish(errors, draftOf(body, errors));
}

export function validatePayRuleEdit(raw: unknown): Validated<PayRuleEditInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["revision", ...DRAFT_KEYS], errors);

  return finish(errors, {
    revision: revisionOf(body, errors),
    draft: draftOf(body, errors)
  });
}

export function validatePayRulePublication(
  raw: unknown
): Validated<PayRulePublicationInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["revision", "decisions"], errors);
  const revision = revisionOf(body, errors);
  const list = body.decisions;

  if (!Array.isArray(list) || list.length > MAX_PAY_RULE_RUN_DECISIONS) {
    errors.push({
      field: "decisions",
      message: `decisions must be a list of at most ${MAX_PAY_RULE_RUN_DECISIONS} entries, one per affected run and empty when there is none.`
    });

    return finish(errors, { revision, decisions: [] });
  }

  const decisions = list.map((entry): PayRuleRunDecision => {
    const item = asBody(entry, ["runId", "decision", "reason"], errors);

    return {
      runId: text(
        item,
        "runId",
        (value) => UUID_PATTERN.test(value),
        "must be a UUID.",
        errors
      ).toLowerCase(),
      decision: text(
        item,
        "decision",
        (value) =>
          (PAY_RULE_RUN_DECISIONS as readonly string[]).includes(value),
        `must be one of ${PAY_RULE_RUN_DECISIONS.join(", ")}.`,
        errors
      ) as PayRuleRunDecisionKind,
      reason: text(
        item,
        "reason",
        (value) => isNote(value, MAX_PAY_RULE_DECISION_REASON),
        `${noteOf(MAX_PAY_RULE_DECISION_REASON)} Never name a person.`,
        errors
      )
    };
  });

  if (new Set(decisions.map((item) => item.runId)).size !== decisions.length) {
    errors.push({
      field: "decisions",
      message: "decisions names a run at most once."
    });
  }

  return finish(errors, { revision, decisions });
}
