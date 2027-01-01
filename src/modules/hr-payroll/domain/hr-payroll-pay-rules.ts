/**
 * The pay rule engine (Issue #958; `docs/awcms/hr-payroll.md` section 7.3).
 * PURE: no database, no clock, no I/O, so the same version and input give the
 * same amount on any machine in any year.
 *
 * IT CONTAINS NO RATE, NO CEILING, NO CATEGORY AND NO NAME OF A LAW. A tenant
 * writes those into versions of its own and answers for their content.
 *
 * Two steps: `selectPayRuleVersion` says which published version applies to a
 * date or a period, `evaluatePayRule` says what it yields. Both fail closed:
 * without one certain version, or with terms the engine cannot read, there is no
 * amount. A calculation kind is one of a closed set; there is no expression and
 * no `eval`.
 *
 * What comes in is checked here, whatever its type says: a date that is not a
 * real `YYYY-MM-DD` text would compare as text and pick a version silently.
 *
 * A base is a person's pay. NO MESSAGE OF THIS FILE EVER REPEATS A VALUE: errors
 * carry a code and a fixed text, because they reach logs.
 */

import { isRealDate } from "../../_shared/calendar-date";

export const PAY_RULE_SELECTION_BASES = [
  "due_date",
  "work_period",
  "contribution_month"
] as const;
export type PayRuleSelectionBasis = (typeof PAY_RULE_SELECTION_BASES)[number];

/**
 * The element kinds a rule set can declare (`sql/1510`). The element code of a
 * `deduction` set is the code of a deduction type; `recovery` belongs to
 * reversals.
 */
export const PAY_RULE_ELEMENT_KINDS = [
  "earning",
  "deduction",
  "withholding",
  "employer_contribution"
] as const;
export type PayRuleElementKind = (typeof PAY_RULE_ELEMENT_KINDS)[number];

/** The two bases that `earning` lines form and that other rules are computed from. */
export const PAY_RULE_BASES = ["gross", "taxable"] as const;
export type PayRuleBase = (typeof PAY_RULE_BASES)[number];

/** Base pay comes from the approved compensation, never from a set (`sql/1490`). */
export const PAY_RULE_RESERVED_ELEMENT_CODE = "base_pay";

export const PAY_RULE_CALCULATION_KINDS = [
  "fixed",
  "percent",
  "progressive_bracket",
  "lookup"
] as const;
export type PayRuleCalculationKind =
  (typeof PAY_RULE_CALCULATION_KINDS)[number];

export const PAY_RULE_ROUNDING_MODES = [
  "half_up",
  "half_even",
  "down",
  "up"
] as const;
export type PayRuleRoundingMode = (typeof PAY_RULE_ROUNDING_MODES)[number];

/** Round to a whole multiple of `unit`, for example "1000" or "0.01". */
export type PayRuleRounding = { mode: PayRuleRoundingMode; unit: string };

/** Most tiers of a bracket rule, and rows of a lookup rule. */
export const MAX_PAY_RULE_ROWS = 200;

/** A marginal tier: the rate of the part of the base up to `upTo` (inclusive). */
export type PayRuleTier = { upTo: string | null; rate: string };
/** A lookup row: the rate of the WHOLE base of a category, up to `upTo`. */
export type PayRuleLookupRow = PayRuleTier & { category: string };

type Bounds = {
  /** The base is raised to this before the rule is applied. */
  baseFloor: string | null;
  /** The base is lowered to this before the rule is applied. */
  baseCap: string | null;
  resultFloor: string | null;
  resultCap: string | null;
};

export type PayRuleTerms =
  | { kind: "fixed"; parameters: { amount: string } }
  | { kind: "percent"; parameters: { rate: string } & Bounds }
  | { kind: "progressive_bracket"; parameters: { tiers: PayRuleTier[] } }
  | { kind: "lookup"; parameters: { rows: PayRuleLookupRow[] } };

export type PayRuleVersion = PayRuleTerms & {
  id: string;
  status: "draft" | "published";
  effectiveFrom: string;
  /** EXCLUSIVE; `null` has no end. */
  effectiveTo: string | null;
  /**
   * `null` while a draft. UTC ISO text of ONE precision for every version
   * (microseconds, as the database keeps it): the text is compared as it is.
   */
  publishedAt: string | null;
  /** `null`: the base is used as it is. */
  baseRounding: PayRuleRounding | null;
  resultRounding: PayRuleRounding;
};

// Exact decimals --------------------------------------------------------------

/** Amounts carry at most 4 decimals and rates at most 6, so 10 hold a product. */
const SCALE = 10;
const ONE = 10n ** BigInt(SCALE);
const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/;
/** A fraction of the base: "0.025" is 2.5 percent. */
const RATE_PATTERN = /^(?:0|[1-9]\d?)(?:\.\d{1,6})?$/;
const CATEGORY_PATTERN = /^[a-z0-9][a-z0-9_./-]{0,39}$/;
/** An amount stays below 10^12, as in the tables of pay. */
const LIMIT = 10n ** 12n * ONE;

function scaled(value: string): bigint {
  const [whole = "0", fraction = ""] = value.split(".");

  return BigInt(whole) * ONE + BigInt(fraction.padEnd(SCALE, "0"));
}

/** A non-negative scaled value as an amount with 4 decimals. */
function amountText(value: bigint): string {
  const step = ONE / 10_000n;
  const units = value / step;

  return `${units / 10_000n}.${String(units % 10_000n).padStart(4, "0")}`;
}

/** `value` is not negative and `unit` is above zero. */
function round(value: bigint, rounding: PayRuleRounding): bigint {
  const unit = scaled(rounding.unit);
  const rest = value % unit;

  if (rest === 0n) return value;

  const down = value - rest;
  const twice = rest * 2n;
  const up =
    rounding.mode === "up" ||
    (rounding.mode === "half_up" && twice >= unit) ||
    (rounding.mode === "half_even" &&
      (twice > unit || (twice === unit && (down / unit) % 2n === 1n)));

  return up ? down + unit : down;
}

// Parameters ------------------------------------------------------------------

export type PayRuleError = { field: string; message: string };

export type PayRuleTermsResult =
  | { valid: true; terms: PayRuleTerms }
  | { valid: false; errors: PayRuleError[] };

function record(
  raw: unknown,
  allowed: readonly string[],
  at: string,
  errors: PayRuleError[]
): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push({ field: at, message: `${at} must be an object.` });
    return {};
  }

  // The unknown key is not repeated: it is caller text.
  if (Object.keys(raw).some((key) => !allowed.includes(key))) {
    errors.push({
      field: at,
      message: `${at} accepts only ${allowed.join(", ")}.`
    });
  }

  return raw as Record<string, unknown>;
}

function matching(
  value: unknown,
  pattern: RegExp,
  field: string,
  errors: PayRuleError[]
): string {
  if (typeof value === "string" && pattern.test(value)) return value;

  errors.push({
    field,
    message: `${field} must be a string of the accepted form.`
  });

  return "0";
}

function optionalAmount(
  value: unknown,
  field: string,
  errors: PayRuleError[]
): string | null {
  return value === undefined || value === null
    ? null
    : matching(value, AMOUNT_PATTERN, field, errors);
}

function rows(
  raw: unknown,
  at: string,
  errors: PayRuleError[]
): readonly unknown[] {
  if (Array.isArray(raw) && raw.length > 0 && raw.length <= MAX_PAY_RULE_ROWS) {
    return raw;
  }

  errors.push({
    field: at,
    message: `${at} must be a list of 1 to ${MAX_PAY_RULE_ROWS} entries.`
  });

  return [];
}

/** The limits of a list rise strictly and only the last one is open. */
function checkLimits(
  tiers: readonly PayRuleTier[],
  at: string,
  errors: PayRuleError[]
): void {
  const rising = tiers.every((tier, index) => {
    if (index === tiers.length - 1) return tier.upTo === null;

    const before = index === 0 ? "0" : tiers[index - 1]!.upTo;

    return (
      tier.upTo !== null &&
      before !== null &&
      scaled(tier.upTo) > scaled(before)
    );
  });

  if (!rising) {
    errors.push({
      field: at,
      message: `${at} must rise strictly in upTo, and only the last entry has upTo null.`
    });
  }
}

/** Terms the engine can read, or why not. Unknown keys are refused. */
export function parsePayRuleTerms(
  kind: unknown,
  raw: unknown
): PayRuleTermsResult {
  const errors: PayRuleError[] = [];
  let terms: PayRuleTerms;

  if (kind === "fixed") {
    const body = record(raw, ["amount"], "parameters", errors);

    terms = {
      kind,
      parameters: {
        amount: matching(body.amount, AMOUNT_PATTERN, "amount", errors)
      }
    };
  } else if (kind === "percent") {
    const body = record(
      raw,
      ["rate", "baseFloor", "baseCap", "resultFloor", "resultCap"],
      "parameters",
      errors
    );
    const parameters = {
      rate: matching(body.rate, RATE_PATTERN, "rate", errors),
      baseFloor: optionalAmount(body.baseFloor, "baseFloor", errors),
      baseCap: optionalAmount(body.baseCap, "baseCap", errors),
      resultFloor: optionalAmount(body.resultFloor, "resultFloor", errors),
      resultCap: optionalAmount(body.resultCap, "resultCap", errors)
    };

    for (const [floor, cap, field] of [
      [parameters.baseFloor, parameters.baseCap, "baseCap"],
      [parameters.resultFloor, parameters.resultCap, "resultCap"]
    ] as const) {
      if (floor !== null && cap !== null && scaled(cap) < scaled(floor)) {
        errors.push({
          field,
          message: `${field} must not be below its floor.`
        });
      }
    }

    terms = { kind, parameters };
  } else if (kind === "progressive_bracket") {
    const body = record(raw, ["tiers"], "parameters", errors);
    const tiers = rows(body.tiers, "tiers", errors).map((entry) => {
      const tier = record(entry, ["upTo", "rate"], "tiers", errors);

      return {
        upTo: optionalAmount(tier.upTo, "tiers.upTo", errors),
        rate: matching(tier.rate, RATE_PATTERN, "tiers.rate", errors)
      };
    });

    if (tiers.length > 0) checkLimits(tiers, "tiers", errors);

    terms = { kind, parameters: { tiers } };
  } else if (kind === "lookup") {
    const body = record(raw, ["rows"], "parameters", errors);
    const table = rows(body.rows, "rows", errors).map((entry) => {
      const row = record(entry, ["category", "upTo", "rate"], "rows", errors);

      return {
        category: matching(
          row.category,
          CATEGORY_PATTERN,
          "rows.category",
          errors
        ),
        upTo: optionalAmount(row.upTo, "rows.upTo", errors),
        rate: matching(row.rate, RATE_PATTERN, "rows.rate", errors)
      };
    });

    for (const category of new Set(table.map((row) => row.category))) {
      checkLimits(
        table.filter((row) => row.category === category),
        "rows",
        errors
      );
    }

    terms = { kind, parameters: { rows: table } };
  } else {
    errors.push({
      field: "calculationKind",
      message: `calculationKind must be one of ${PAY_RULE_CALCULATION_KINDS.join(", ")}.`
    });

    return { valid: false, errors };
  }

  return errors.length > 0 ? { valid: false, errors } : { valid: true, terms };
}

// Selection -------------------------------------------------------------------

export class PayRuleSelectionError extends Error {
  constructor(
    readonly code: "DATES_INVALID" | "VERSIONS_INVALID",
    message: string
  ) {
    super(message);
    this.name = "PayRuleSelectionError";
  }
}

const MONTH_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;
/** The one spelling of `publishedAt`: UTC with microseconds. */
const INSTANT_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/;

function isInstant(value: unknown): boolean {
  const day =
    typeof value === "string" ? INSTANT_PATTERN.exec(value)?.[1] : undefined;

  return day !== undefined && isRealDate(day);
}

/** What a calculation knows about its dates; each basis reads one of them. */
export type PayRuleDates =
  | { basis: "due_date"; dueDate: string }
  | { basis: "work_period"; startsOn: string; endsOn: string }
  /** `YYYY-MM`. */
  | { basis: "contribution_month"; month: string };

export type PayRuleSelection =
  | { outcome: "ok"; version: PayRuleVersion }
  /** The run stops: no published version is in force. */
  | { outcome: "no_version" }
  /**
   * The run stops: the rules change inside the period, and the engine does not
   * choose a day or split the period by itself.
   */
  | { outcome: "changes_inside_period" };

function dateRange(dates: PayRuleDates): [string, string] {
  let range: [unknown, unknown] | null = null;

  if (dates.basis === "due_date") {
    range = [dates.dueDate, dates.dueDate];
  } else if (dates.basis === "work_period") {
    range = [dates.startsOn, dates.endsOn];
  } else if (
    dates.basis === "contribution_month" &&
    typeof dates.month === "string" &&
    MONTH_PATTERN.test(dates.month)
  ) {
    const [year, month] = dates.month.split("-").map(Number) as [
      number,
      number
    ];
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();

    range = [`${dates.month}-01`, `${dates.month}-${String(last)}`];
  }

  if (range) {
    const [from, to] = range;

    if (isRealDate(from) && isRealDate(to) && from <= to) return [from, to];
  }

  throw new PayRuleSelectionError(
    "DATES_INVALID",
    "Dates must be real calendar dates (YYYY-MM-DD) with the start not after the end, or a month (YYYY-MM)."
  );
}

/**
 * The published versions, each checked. Two with one start and one publication
 * time have no order, so they are refused rather than chosen between.
 */
function publishedOf(
  versions: readonly PayRuleVersion[]
): readonly PayRuleVersion[] {
  const published = versions.filter(
    (version) => version.status === "published"
  );
  const orders = new Set<string>();

  for (const version of published) {
    const readable =
      isRealDate(version.effectiveFrom) &&
      (version.effectiveTo === null || isRealDate(version.effectiveTo)) &&
      isInstant(version.publishedAt);
    const order = `${version.effectiveFrom}|${version.publishedAt}`;

    if (!readable || orders.has(order)) {
      throw new PayRuleSelectionError(
        "VERSIONS_INVALID",
        "The published versions of the rule set cannot be put in one order."
      );
    }

    orders.add(order);
  }

  return published;
}

/** The latest start wins, then the latest publication. `null` when it ended. */
function inForceOn(
  published: readonly PayRuleVersion[],
  date: string
): PayRuleVersion | null {
  let winner: PayRuleVersion | null = null;

  for (const version of published) {
    if (version.effectiveFrom > date) continue;

    if (
      winner === null ||
      version.effectiveFrom > winner.effectiveFrom ||
      (version.effectiveFrom === winner.effectiveFrom &&
        version.publishedAt! > winner.publishedAt!)
    ) {
      winner = version;
    }
  }

  return winner?.effectiveTo && date >= winner.effectiveTo ? null : winner;
}

/** Of the versions of ONE rule set. A draft is never selected. */
export function selectPayRuleVersion(
  versions: readonly PayRuleVersion[],
  dates: PayRuleDates
): PayRuleSelection {
  const [from, to] = dateRange(dates);
  const published = publishedOf(versions);
  const first = inForceOn(published, from);
  const last = inForceOn(published, to);

  if (first === null && last === null) {
    // A version that starts and ends inside the period leaves part of it covered.
    return published.some(
      (version) => version.effectiveFrom > from && version.effectiveFrom <= to
    )
      ? { outcome: "changes_inside_period" }
      : { outcome: "no_version" };
  }

  const changes =
    first?.id !== last?.id ||
    published.some(
      (version) => version.effectiveFrom > from && version.effectiveFrom <= to
    );

  return changes
    ? { outcome: "changes_inside_period" }
    : { outcome: "ok", version: first! };
}

// Evaluation ------------------------------------------------------------------

export class PayRuleEvaluationError extends Error {
  constructor(
    readonly code:
      | "RULE_INVALID"
      | "BASE_REQUIRED"
      | "BASE_INVALID"
      | "CATEGORY_UNKNOWN"
      | "OUT_OF_RANGE",
    message: string
  ) {
    super(message);
    this.name = "PayRuleEvaluationError";
  }
}

export type PayRuleInput = {
  /** The component of the run the rule applies to. Not used by a fixed rule. */
  base?: string;
  /** Used by a lookup rule only. */
  category?: string;
};

export type PayRuleResult = {
  /** What a run records, so that the amount can be derived again. */
  ruleVersionId: string;
  /** 4 decimals. */
  amount: string;
  /** The base after its bounds and its rounding; `null` for a fixed rule. */
  appliedBase: string | null;
};

function clamp(
  value: bigint,
  floor: string | null,
  cap: string | null
): bigint {
  if (floor !== null && value < scaled(floor)) return scaled(floor);
  if (cap !== null && value > scaled(cap)) return scaled(cap);

  return value;
}

/** `rate` of `base`. Exact: 4 decimals times 6 decimals fit in the scale. */
function share(base: bigint, rate: string): bigint {
  return (base * scaled(rate)) / ONE;
}

/** A mode of the closed set and a unit above zero, whatever the type says. */
export function isPayRuleRounding(
  rounding: unknown
): rounding is PayRuleRounding {
  if (typeof rounding !== "object" || rounding === null) return false;

  const { mode, unit } = rounding as Partial<PayRuleRounding>;

  return (
    (PAY_RULE_ROUNDING_MODES as readonly unknown[]).includes(mode) &&
    typeof unit === "string" &&
    AMOUNT_PATTERN.test(unit) &&
    scaled(unit) > 0n
  );
}

/**
 * Terms and rounding as stored are read again: nothing is assumed about them.
 * What is returned is the PARSED form, where an omitted bound or limit is `null`.
 */
function readTerms(version: PayRuleVersion): PayRuleTerms {
  const parsed = parsePayRuleTerms(version.kind, version.parameters);
  const base = version.baseRounding ?? null;

  if (
    !parsed.valid ||
    !version.resultRounding ||
    !isPayRuleRounding(version.resultRounding) ||
    (base !== null && !isPayRuleRounding(base))
  ) {
    throw new PayRuleEvaluationError(
      "RULE_INVALID",
      "The terms of this rule version cannot be read."
    );
  }

  return parsed.terms;
}

function baseOf(
  terms: PayRuleTerms,
  rounding: PayRuleRounding | null,
  input: PayRuleInput
): bigint {
  if (input.base === undefined) {
    throw new PayRuleEvaluationError("BASE_REQUIRED", "The rule needs a base.");
  }

  if (typeof input.base !== "string" || !AMOUNT_PATTERN.test(input.base)) {
    throw new PayRuleEvaluationError(
      "BASE_INVALID",
      "The base must be a decimal string, not negative, below 10^12, with at most 4 decimals."
    );
  }

  let base = scaled(input.base);

  if (terms.kind === "percent") {
    base = clamp(base, terms.parameters.baseFloor, terms.parameters.baseCap);
  }

  return rounding ? round(base, rounding) : base;
}

/**
 * The amount one version yields. Order: the bounds of the base, the rounding of
 * the base, the calculation, the rounding of the result, the bounds of the
 * result.
 */
export function evaluatePayRule(
  version: PayRuleVersion,
  input: PayRuleInput
): PayRuleResult {
  let base: bigint | null = null;
  let exact: bigint;

  const terms = readTerms(version);

  if (terms.kind === "fixed") {
    exact = scaled(terms.parameters.amount);
  } else {
    base = baseOf(terms, version.baseRounding ?? null, input);

    if (terms.kind === "percent") {
      exact = share(base, terms.parameters.rate);
    } else if (terms.kind === "progressive_bracket") {
      let below = 0n;
      exact = 0n;

      for (const tier of terms.parameters.tiers) {
        const limit = tier.upTo === null ? base : scaled(tier.upTo);
        const top = base < limit ? base : limit;

        if (top > below) exact += share(top - below, tier.rate);
        below = limit;
      }
    } else {
      const applied = base;
      const row = terms.parameters.rows.find(
        (entry) =>
          entry.category === input.category &&
          (entry.upTo === null || applied <= scaled(entry.upTo))
      );

      if (!row) {
        throw new PayRuleEvaluationError(
          "CATEGORY_UNKNOWN",
          "The rule has no row for this category."
        );
      }

      exact = share(base, row.rate);
    }
  }

  let amount = round(exact, version.resultRounding);

  if (terms.kind === "percent") {
    amount = clamp(
      amount,
      terms.parameters.resultFloor,
      terms.parameters.resultCap
    );
  }

  if (amount >= LIMIT || (base !== null && base >= LIMIT)) {
    throw new PayRuleEvaluationError(
      "OUT_OF_RANGE",
      "A value of the calculation is not below 10^12."
    );
  }

  return {
    ruleVersionId: version.id,
    amount: amountText(amount),
    appliedBase: base === null ? null : amountText(base)
  };
}
