/**
 * The calculation of a regular payroll run (Issue #960; `docs/awcms/hr-payroll.md`
 * section 7.3; owner decisions of 1 January 2027). PURE: no database, no clock, no I/O.
 *
 * IT CONTAINS NO RATE, NO CEILING, NO CATEGORY AND NO NAME OF A LAW.
 *
 * It fails closed. What is not decided, or cannot be read with certainty, is a finding and
 * never a guess. A finding about a rule or a setting holds the whole run: no line is
 * produced. A finding about a person holds that person. Money is a scaled integer of four
 * decimals, never a number.
 */
import {
  evaluatePayRule,
  PayRuleEvaluationError,
  PayRuleSelectionError,
  selectPayRuleVersion,
  type PayRuleBase,
  type PayRuleDates,
  type PayRuleElementKind,
  type PayRuleSelectionBasis,
  type PayRuleVersion
} from "./hr-payroll-pay-rules";

/** Bounds of one calculation (finding PS-16). Above them nothing is calculated. */
export const MAX_RUN_EMPLOYEES = 1000;
export const MAX_RUN_LINES = 20_000;
export const MAX_RUN_CALCULATIONS = 50;

export const PAYROLL_FINDING_CODES = [
  // The whole run.
  "calculation_settings_missing",
  "period_not_one_month",
  "no_one_to_pay",
  "rule_set_undeclared",
  "rule_set_ended",
  "rule_changes_inside_period",
  "rule_set_retires_inside_period",
  "contribution_month_ambiguous",
  "rule_needs_base_on_earning",
  "rule_base_missing",
  "lookup_category_unknown",
  "deduction_type_unusable",
  "element_shared_by_sets",
  "rule_unreadable",
  // One person.
  "processing_restricted",
  "employment_deleted",
  "multiple_employments",
  "employment_status_undecided",
  "compensation_missing",
  "compensation_gap",
  "currency_mismatch",
  "pay_basis_unsupported",
  "amount_out_of_range",
  "deductions_exceed_earnings",
  "deduction_limit_exceeded"
] as const;
export type PayrollFindingCode = (typeof PAYROLL_FINDING_CODES)[number];

export type PayrollFinding = {
  code: PayrollFindingCode;
  employmentId: string | null;
  ruleSetId: string | null;
};

export type CalculationPeriod = {
  startsOn: string;
  endsOn: string;
  payDate: string;
};

export type CalculationSettings = {
  basePayCountsInGross: boolean;
  basePayCountsInTaxable: boolean;
  /** A decimal string above zero. */
  prorationRoundingUnit: string;
};

export type CalculationRuleSet = {
  id: string;
  selectionBasis: PayRuleSelectionBasis;
  elementKind: PayRuleElementKind | null;
  elementCode: string | null;
  countsInGross: boolean | null;
  countsInTaxable: boolean | null;
  ruleBase: PayRuleBase | null;
  /** Of a CONFIRMED retirement: the first day on which the set no longer applies. */
  retiredFrom: string | null;
  /** The published type with evidence on the type, of a `deduction` set. */
  deductionTypeId: string | null;
  /** Published versions only. */
  versions: readonly PayRuleVersion[];
};

export type AppliedRule = {
  ruleSetId: string;
  ruleVersionId: string;
  elementKind: PayRuleElementKind;
  elementCode: string;
  countsInGross: boolean | null;
  countsInTaxable: boolean | null;
  ruleBase: PayRuleBase | null;
  deductionTypeId: string | null;
  /** The first day the version was selected for. */
  selectedFor: string;
};

export type RulePlan = {
  rules: { rule: AppliedRule; version: PayRuleVersion }[];
  findings: PayrollFinding[];
};

export type CalculationCompensation = {
  id: string;
  version: number;
  effectiveFrom: string;
  payBasis: "monthly" | "daily" | "hourly";
  baseAmount: string;
  currencyCode: string;
};

export type CalculationEmployee = {
  employmentId: string;
  profileId: string;
  /** Soft-deleted, with days in the period. Never paid, never dropped silently. */
  deleted: boolean;
  hiredOn: string;
  /** The last working day. It is paid. */
  terminatedOn: string | null;
  restricted: boolean;
  /** A term `on_leave` or `suspended` touches the period. */
  statusUndecided: boolean;
  /** Approved versions that start on or before the last day of the period. */
  compensations: readonly CalculationCompensation[];
};

export type CalculatedLine = {
  employmentId: string;
  elementKind: PayRuleElementKind;
  elementCode: string;
  amount: string;
  basis: "compensation" | "calendar_days" | "rule";
  /** Calendar days, on a prorated base pay. */
  units: number | null;
  compensationId: string | null;
  deductionTypeId: string | null;
  ruleVersionId: string | null;
};

export type CalculationResult = {
  rules: AppliedRule[];
  findings: PayrollFinding[];
  lines: CalculatedLine[];
};

// Dates and amounts -----------------------------------------------------------

const DAY_MS = 86_400_000;

const dayNumber = (date: string): number =>
  Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const dayText = (day: number): string =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

const MINOR = 10_000n;
const LIMIT = 10n ** 12n * MINOR;

function minor(amount: string): bigint {
  const [whole = "0", fraction = ""] = amount.split(".");

  return BigInt(whole) * MINOR + BigInt(fraction.padEnd(4, "0").slice(0, 4));
}

const amountText = (value: bigint): string =>
  `${value / MINOR}.${String(value % MINOR).padStart(4, "0")}`;

/**
 * Whether a period is exactly one calendar month: it ends the day before the same day of
 * the next month (26 March to 25 April). A start whose day the next month does not have
 * (31 January) has no such day: what one month is from there is not decided, so no period
 * with that start is accepted.
 */
export function isOneMonth(startsOn: string, endsOn: string): boolean {
  const [year, month, day] = startsOn.split("-").map(Number) as [
    number,
    number,
    number
  ];
  // `month` is one-based, so as a zero-based month it is the next one.
  const next = new Date(Date.UTC(year, month, day));

  return (
    next.getUTCDate() === day &&
    dayNumber(endsOn) === next.getTime() / DAY_MS - 1
  );
}

// Rules -----------------------------------------------------------------------

type SetChoice =
  | { kind: "skip" }
  | { kind: "finding"; code: PayrollFindingCode }
  | { kind: "apply"; version: PayRuleVersion; selectedFor: string };

function chooseForDates(
  set: CalculationRuleSet,
  dates: PayRuleDates,
  from: string,
  to: string
): SetChoice {
  if (set.retiredFrom !== null && set.retiredFrom <= from) {
    return { kind: "skip" };
  }
  if (set.elementKind === null || set.elementCode === null) {
    return { kind: "finding", code: "rule_set_undeclared" };
  }
  // A set whose first version starts later is not in force yet.
  if (set.versions.every((version) => version.effectiveFrom > to)) {
    return { kind: "skip" };
  }
  if (set.retiredFrom !== null && set.retiredFrom <= to) {
    return { kind: "finding", code: "rule_set_retires_inside_period" };
  }

  try {
    const selection = selectPayRuleVersion(set.versions, dates);

    if (selection.outcome === "no_version") {
      return { kind: "finding", code: "rule_set_ended" };
    }

    return selection.outcome === "ok"
      ? { kind: "apply", version: selection.version, selectedFor: from }
      : { kind: "finding", code: "rule_changes_inside_period" };
  } catch (error) {
    if (error instanceof PayRuleSelectionError) {
      return { kind: "finding", code: "rule_unreadable" };
    }
    throw error;
  }
}

function monthRange(month: string): [string, string] {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();

  return [`${month}-01`, `${month}-${String(last)}`];
}

function chooseVersion(
  set: CalculationRuleSet,
  period: CalculationPeriod
): SetChoice {
  if (set.selectionBasis === "work_period") {
    return chooseForDates(
      set,
      {
        basis: "work_period",
        startsOn: period.startsOn,
        endsOn: period.endsOn
      },
      period.startsOn,
      period.endsOn
    );
  }

  if (set.selectionBasis === "due_date") {
    // The planned pay date is the only due date that is recorded.
    return chooseForDates(
      set,
      { basis: "due_date", dueDate: period.payDate },
      period.payDate,
      period.payDate
    );
  }

  // Which contribution month a run belongs to is not recorded. Every month it can be
  // has to give the same answer.
  const months = [
    ...new Set(
      [period.startsOn, period.endsOn, period.payDate].map((date) =>
        date.slice(0, 7)
      )
    )
  ];
  const choices = months.map((month) => {
    const [from, to] = monthRange(month);

    return chooseForDates(
      set,
      { basis: "contribution_month", month },
      from,
      to
    );
  });
  const answer = (choice: SetChoice): string =>
    choice.kind === "apply"
      ? choice.version.id
      : choice.kind === "finding"
        ? choice.code
        : "skip";

  return new Set(choices.map(answer)).size === 1
    ? choices[0]!
    : { kind: "finding", code: "contribution_month_ambiguous" };
}

/** What is wrong with applying this version of this set, or `null`. */
function unusable(
  set: CalculationRuleSet,
  version: PayRuleVersion
): PayrollFindingCode | null {
  if (set.elementKind === "earning") {
    if (set.countsInGross === null || set.countsInTaxable === null) {
      return "rule_set_undeclared";
    }
    // The earnings form the bases, so no base exists while they are computed.
    if (version.kind !== "fixed") return "rule_needs_base_on_earning";
  } else if (version.kind !== "fixed" && set.ruleBase === null) {
    return "rule_base_missing";
  }

  // A category of a person is not recorded.
  if (version.kind === "lookup") return "lookup_category_unknown";

  return set.elementKind === "deduction" && set.deductionTypeId === null
    ? "deduction_type_unusable"
    : null;
}

/** Which version of which set applies in a period, and what holds the run. */
export function planRules(
  sets: readonly CalculationRuleSet[],
  period: CalculationPeriod
): RulePlan {
  const plan: RulePlan = { rules: [], findings: [] };
  const hold = (code: PayrollFindingCode, ruleSetId: string) =>
    plan.findings.push({ code, employmentId: null, ruleSetId });

  for (const set of [...sets].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    // A set without a published version is a draft, not a rule.
    if (set.versions.length === 0) continue;

    const choice = chooseVersion(set, period);

    if (choice.kind === "skip") continue;
    if (choice.kind === "finding") {
      hold(choice.code, set.id);
      continue;
    }

    const problem = unusable(set, choice.version);

    if (problem) {
      hold(problem, set.id);
      continue;
    }

    plan.rules.push({
      version: choice.version,
      rule: {
        ruleSetId: set.id,
        ruleVersionId: choice.version.id,
        elementKind: set.elementKind!,
        elementCode: set.elementCode!,
        countsInGross: set.countsInGross,
        countsInTaxable: set.countsInTaxable,
        ruleBase: set.ruleBase,
        deductionTypeId: set.deductionTypeId,
        selectedFor: choice.selectedFor
      }
    });
  }

  // Whether two sets may give one element is not decided.
  const element = (rule: AppliedRule) =>
    `${rule.elementKind}:${rule.elementCode}`;
  const seen = new Map<string, number>();

  for (const { rule } of plan.rules) {
    seen.set(element(rule), (seen.get(element(rule)) ?? 0) + 1);
  }
  for (const { rule } of plan.rules) {
    if (seen.get(element(rule))! > 1) {
      hold("element_shared_by_sets", rule.ruleSetId);
    }
  }

  return plan;
}

// People ----------------------------------------------------------------------

type PersonResult =
  { lines: CalculatedLine[] } | { findings: PayrollFindingCode[] };

/** The version in force on a day: the latest start, then the highest number. */
function inForce(
  versions: readonly CalculationCompensation[],
  date: string
): CalculationCompensation | null {
  let winner: CalculationCompensation | null = null;

  for (const version of versions) {
    if (version.effectiveFrom > date) continue;
    if (
      winner === null ||
      version.effectiveFrom > winner.effectiveFrom ||
      (version.effectiveFrom === winner.effectiveFrom &&
        version.version > winner.version)
    ) {
      winner = version;
    }
  }

  return winner;
}

/**
 * Base pay, prorated by calendar days for an employment that starts, ends or changes
 * inside the period. Only a prorated amount is rounded, half up, to the unit of the
 * tenant. The total is rounded once: each line is the difference of two rounded running
 * sums, so the lines add up to it exactly.
 */
function basePayLines(
  employee: CalculationEmployee,
  period: CalculationPeriod,
  settings: CalculationSettings | null,
  currencyCode: string
): PersonResult {
  const first = dayNumber(period.startsOn);
  const last = dayNumber(period.endsOn);
  const periodDays = last - first + 1;
  const from = Math.max(first, dayNumber(employee.hiredOn));
  const to =
    employee.terminatedOn === null
      ? last
      : Math.min(last, dayNumber(employee.terminatedOn));

  if (to < from) return { lines: [] };

  if (!inForce(employee.compensations, dayText(from))) {
    const later = employee.compensations.some(
      (version) => dayNumber(version.effectiveFrom) <= to
    );

    return { findings: [later ? "compensation_gap" : "compensation_missing"] };
  }

  const starts = [
    ...new Set([
      from,
      ...employee.compensations
        .map((version) => dayNumber(version.effectiveFrom))
        .filter((day) => day > from && day <= to)
    ])
  ].sort((a, b) => a - b);
  const segments: { version: CalculationCompensation; days: number }[] = [];
  const findings = new Set<PayrollFindingCode>();

  for (const [index, start] of starts.entries()) {
    const version = inForce(employee.compensations, dayText(start))!;
    const days = (starts[index + 1] ?? to + 1) - start;
    const before = segments.at(-1);

    if (version.currencyCode !== currencyCode) {
      findings.add("currency_mismatch");
    }
    if (version.payBasis !== "monthly") findings.add("pay_basis_unsupported");

    // The same pay goes on under a newer version: nothing changed for the amount.
    if (
      before &&
      minor(before.version.baseAmount) === minor(version.baseAmount) &&
      before.version.payBasis === version.payBasis &&
      before.version.currencyCode === version.currencyCode
    ) {
      before.version = version;
      before.days += days;
    } else {
      segments.push({ version, days });
    }
  }

  if (findings.size > 0) return { findings: [...findings] };

  const line = (
    version: CalculationCompensation,
    amount: bigint,
    days: number | null
  ): CalculatedLine => ({
    employmentId: employee.employmentId,
    elementKind: "earning",
    elementCode: "base_pay",
    amount: amountText(amount),
    basis: days === null ? "compensation" : "calendar_days",
    units: days,
    compensationId: version.id,
    deductionTypeId: null,
    ruleVersionId: null
  });

  if (segments.length === 1 && segments[0]!.days === periodDays) {
    const { version } = segments[0]!;
    const amount = minor(version.baseAmount);

    return amount < LIMIT
      ? { lines: [line(version, amount, null)] }
      : { findings: ["amount_out_of_range"] };
  }

  // The run is held anyway without settings; the caller reports that.
  if (!settings) return { lines: [] };

  const unit = minor(settings.prorationRoundingUnit);
  const divisor = BigInt(periodDays) * unit;
  let sum = 0n;
  let paid = 0n;

  const lines = segments.map(({ version, days }) => {
    sum += minor(version.baseAmount) * BigInt(days);
    const upTo = ((2n * sum + divisor) / (2n * divisor)) * unit;
    const amount = upTo - paid;
    paid = upTo;

    return line(version, amount, days);
  });

  return paid < LIMIT ? { lines } : { findings: ["amount_out_of_range"] };
}

function calculatePerson(
  employee: CalculationEmployee,
  period: CalculationPeriod,
  settings: CalculationSettings | null,
  currencyCode: string,
  plan: RulePlan,
  sharesProfile: boolean
): PersonResult {
  if (employee.restricted) return { findings: ["processing_restricted"] };
  if (employee.deleted) return { findings: ["employment_deleted"] };
  // How two employments of one person are paid together is not decided: rules and
  // limits would apply to each of them.
  if (sharesProfile) return { findings: ["multiple_employments"] };
  if (employee.statusUndecided) {
    return { findings: ["employment_status_undecided"] };
  }

  const base = basePayLines(employee, period, settings, currencyCode);

  if ("findings" in base || base.lines.length === 0) return base;
  // A held rule or a missing setting: the person was looked at, nothing is computed.
  if (!settings || plan.findings.length > 0) return { lines: [] };

  const lines = [...base.lines];
  const basePay = lines.reduce((sum, line) => sum + minor(line.amount), 0n);
  const bases = {
    gross: settings.basePayCountsInGross ? basePay : 0n,
    taxable: settings.basePayCountsInTaxable ? basePay : 0n
  };
  const totals = {
    earning: basePay,
    deduction: 0n,
    withholding: 0n,
    employer_contribution: 0n
  };
  // Earnings first: they form the bases of everything else.
  const ordered = [
    ...plan.rules.filter(({ rule }) => rule.elementKind === "earning"),
    ...plan.rules.filter(({ rule }) => rule.elementKind !== "earning")
  ];

  for (const { rule, version } of ordered) {
    let amount: string;

    try {
      amount = evaluatePayRule(
        version,
        version.kind === "fixed" || rule.ruleBase === null
          ? {}
          : { base: amountText(bases[rule.ruleBase]) }
      ).amount;
    } catch (error) {
      if (error instanceof PayRuleEvaluationError) {
        return {
          findings: [
            error.code === "OUT_OF_RANGE"
              ? "amount_out_of_range"
              : "rule_unreadable"
          ]
        };
      }
      throw error;
    }

    totals[rule.elementKind] += minor(amount);
    if (rule.elementKind === "earning") {
      if (rule.countsInGross) bases.gross += minor(amount);
      if (rule.countsInTaxable) bases.taxable += minor(amount);
    }

    lines.push({
      employmentId: employee.employmentId,
      elementKind: rule.elementKind,
      elementCode: rule.elementCode,
      amount,
      basis: "rule",
      units: null,
      compensationId: null,
      deductionTypeId:
        rule.elementKind === "deduction" ? rule.deductionTypeId : null,
      ruleVersionId: rule.ruleVersionId
    });
  }

  // As the database judges it: never below nothing, and at most half of the payment.
  const payment = totals.earning - totals.withholding;

  if (payment - totals.deduction < 0n) {
    return { findings: ["deductions_exceed_earnings"] };
  }
  if (totals.deduction > 0n && 2n * totals.deduction > payment) {
    return { findings: ["deduction_limit_exceeded"] };
  }

  return { lines };
}

// The run ---------------------------------------------------------------------

export function calculateRegularPayroll(input: {
  period: CalculationPeriod;
  currencyCode: string;
  settings: CalculationSettings | null;
  sets: readonly CalculationRuleSet[];
  employees: readonly CalculationEmployee[];
}): CalculationResult {
  const { period, currencyCode, settings, employees } = input;
  const plan = planRules(input.sets, period);
  const findings: PayrollFinding[] = [...plan.findings];
  const holdRun = (code: PayrollFindingCode) =>
    findings.push({ code, employmentId: null, ruleSetId: null });

  if (!settings) holdRun("calculation_settings_missing");
  // Monthly pay for a period that is not a month is not decided.
  if (!isOneMonth(period.startsOn, period.endsOn)) {
    holdRun("period_not_one_month");
  }
  if (employees.length === 0) holdRun("no_one_to_pay");

  const runHeld = findings.length > 0;
  const lines: CalculatedLine[] = [];
  const employmentsOf = new Map<string, number>();

  for (const { profileId, deleted } of employees) {
    if (!deleted) {
      employmentsOf.set(profileId, (employmentsOf.get(profileId) ?? 0) + 1);
    }
  }

  for (const employee of employees) {
    const result = calculatePerson(
      employee,
      period,
      settings,
      currencyCode,
      plan,
      (employmentsOf.get(employee.profileId) ?? 0) > 1
    );

    if ("findings" in result) {
      for (const code of result.findings) {
        findings.push({
          code,
          employmentId: employee.employmentId,
          ruleSetId: null
        });
      }
    } else if (!runHeld) {
      lines.push(...result.lines);
    }
  }

  // A calculation that says nothing and pays nobody would leave older lines approvable.
  if (findings.length === 0 && lines.length === 0) holdRun("no_one_to_pay");

  return { rules: plan.rules.map(({ rule }) => rule), findings, lines };
}
