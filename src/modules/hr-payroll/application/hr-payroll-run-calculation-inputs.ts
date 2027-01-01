/**
 * The rules a calculation reads, and the questions the later steps of a run ask about it
 * (Issue #960; `docs/awcms/hr-payroll.md` section 7.3; `sql/1530`). No amount of pay and no
 * name leaves this file.
 */
import { createHash } from "node:crypto";

import type { ProcessingRestrictionPort } from "../../_shared/ports/processing-restriction-port";
import { log } from "../../../lib/logging/logger";
import { utcMicrosecondTextSql } from "../../_shared/keyset-pagination";
import {
  MAX_RUN_EMPLOYEES,
  planRules,
  type CalculationCompensation,
  type CalculationEmployee,
  type CalculationPeriod,
  type CalculationRuleSet,
  type CalculationSettings
} from "../domain/hr-payroll-run-calculation";
import type {
  PayRuleCalculationKind,
  PayRuleRoundingMode,
  PayRuleSelectionBasis,
  PayRuleVersion,
  PayRuleElementKind,
  PayRuleBase
} from "../domain/hr-payroll-pay-rules";
import { getPayCalculationSettings } from "./hr-payroll-pay-calculation-store";

type SetRow = {
  id: string;
  selection_basis: PayRuleSelectionBasis;
  element_kind: PayRuleElementKind | null;
  element_code: string | null;
  counts_in_gross: boolean | null;
  counts_in_taxable: boolean | null;
  rule_base: PayRuleBase | null;
  retired_from: string | null;
  deduction_type_id: string | null;
};

type VersionRow = {
  id: string;
  rule_set_id: string;
  calculation_kind: PayRuleCalculationKind;
  parameters: Record<string, unknown>;
  base_rounding_mode: PayRuleRoundingMode | null;
  base_rounding_unit: string | null;
  result_rounding_mode: PayRuleRoundingMode;
  result_rounding_unit: string;
  effective_from: string;
  effective_to: string | null;
  published_at: string;
};

/** Every rule set of the tenant with its published versions and confirmed retirement. */
export async function loadCalculationRuleSets(
  tx: Bun.SQL,
  tenantId: string
): Promise<CalculationRuleSet[]> {
  const sets = (await tx`
    SELECT s.id, s.selection_basis, s.element_kind, s.element_code,
           s.counts_in_gross, s.counts_in_taxable, s.rule_base,
           r.retired_from::text AS retired_from, t.id AS deduction_type_id
    FROM awcms_hr_pay_rule_sets s
    LEFT JOIN awcms_hr_pay_rule_set_retirements r
      ON r.tenant_id = s.tenant_id AND r.rule_set_id = s.id
     AND r.status = 'confirmed'
    -- At most one published version of a code (sql/1153).
    LEFT JOIN awcms_hr_payroll_deduction_types t
      ON s.element_kind = 'deduction' AND t.tenant_id = s.tenant_id
     AND t.code = s.element_code AND t.status = 'published'
     AND t.evidence_scope = 'type'
    WHERE s.tenant_id = ${tenantId}
  `) as SetRow[];
  const publishedAt = tx.unsafe(utcMicrosecondTextSql("published_at", "Z"));
  const versions = (await tx`
    SELECT id, rule_set_id, calculation_kind, parameters, base_rounding_mode,
           trim_scale(base_rounding_unit)::text AS base_rounding_unit,
           result_rounding_mode,
           trim_scale(result_rounding_unit)::text AS result_rounding_unit,
           effective_from::text AS effective_from,
           effective_to::text AS effective_to,
           ${publishedAt} AS published_at
    FROM awcms_hr_pay_rule_versions
    WHERE tenant_id = ${tenantId} AND status = 'published'
  `) as VersionRow[];
  const bySet = new Map<string, PayRuleVersion[]>();

  for (const row of versions) {
    const list = bySet.get(row.rule_set_id) ?? [];

    // The engine reads the parameters again: nothing is assumed about them.
    list.push({
      id: row.id,
      status: "published",
      kind: row.calculation_kind,
      parameters: row.parameters,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
      publishedAt: row.published_at,
      baseRounding:
        row.base_rounding_mode === null || row.base_rounding_unit === null
          ? null
          : { mode: row.base_rounding_mode, unit: row.base_rounding_unit },
      resultRounding: {
        mode: row.result_rounding_mode,
        unit: row.result_rounding_unit
      }
    } as PayRuleVersion);
    bySet.set(row.rule_set_id, list);
  }

  return sets.map((row) => ({
    id: row.id,
    selectionBasis: row.selection_basis,
    elementKind: row.element_kind,
    elementCode: row.element_code,
    countsInGross: row.counts_in_gross,
    countsInTaxable: row.counts_in_taxable,
    ruleBase: row.rule_base,
    retiredFrom: row.retired_from,
    deductionTypeId: row.deduction_type_id,
    versions: bySet.get(row.id) ?? []
  }));
}

export type PersonRow = {
  id: string;
  profile_id: string;
  hired_on: string;
  /** The last working day. */
  terminated_on: string | null;
  deleted: boolean;
  status_undecided: boolean;
};

/**
 * Everybody employed on a day of the period, also a soft-deleted employment, which holds
 * with a finding. `terminated_on` is the last working day.
 *
 * The terms are read in a statement of their own, after the employments are locked: a
 * subquery of the locking statement could answer from the snapshot taken before it waited.
 */
export async function readPeople(
  tx: Bun.SQL,
  tenantId: string,
  startsOn: string,
  endsOn: string,
  lock: boolean
): Promise<PersonRow[]> {
  const rows = (await tx`
    SELECT e.id, e.profile_id, e.hired_on::text AS hired_on,
           e.terminated_on::text AS terminated_on,
           e.deleted_at IS NOT NULL AS deleted
    FROM awcms_hr_employments e
    WHERE e.tenant_id = ${tenantId}
      AND e.hired_on <= ${endsOn}::date
      AND (e.terminated_on IS NULL OR e.terminated_on >= ${startsOn}::date)
    ORDER BY e.id
    LIMIT ${MAX_RUN_EMPLOYEES + 1}
    ${lock ? tx`FOR SHARE` : tx``}
  `) as Omit<PersonRow, "status_undecided">[];
  const undecided = new Set<string>();

  if (rows.length > 0) {
    // The `terminated` term starts on the last working day and closes the term before it
    // on that day. A leave that ran up to it counts on that day too: which status the
    // last day had is not recorded.
    const terms = (await tx`
      SELECT DISTINCT t.employment_id
      FROM awcms_hr_employment_terms t
      JOIN awcms_hr_employments e
        ON e.tenant_id = t.tenant_id AND e.id = t.employment_id
      WHERE t.tenant_id = ${tenantId}
        AND t.employment_id = ANY(${tx.array(
          rows.map((row) => row.id),
          "uuid"
        )}::uuid[])
        AND t.status IN ('on_leave', 'suspended')
        AND t.effective_from <= ${endsOn}::date
        AND (t.effective_to IS NULL OR t.effective_to > ${startsOn}::date
             OR (t.effective_to = ${startsOn}::date
                 AND e.terminated_on = t.effective_to))
    `) as { employment_id: string }[];

    for (const term of terms) undecided.add(term.employment_id);
  }

  return rows.map((row) => ({
    ...row,
    status_undecided: undecided.has(row.id)
  }));
}

/**
 * Locks the employments of the period of a run, so that none is ended or removed between
 * the comparison of the inputs and the end of the transaction. Before the tenant lock, as
 * a calculation locks them.
 */
export async function lockRunPeople(
  tx: Bun.SQL,
  tenantId: string,
  runId: string
): Promise<void> {
  await tx`
    SELECT e.id
    FROM awcms_hr_payroll_runs r
    JOIN awcms_hr_payroll_periods p
      ON p.tenant_id = r.tenant_id AND p.id = r.period_id
    JOIN awcms_hr_employments e
      ON e.tenant_id = r.tenant_id AND e.hired_on <= p.ends_on
     AND (e.terminated_on IS NULL OR e.terminated_on >= p.starts_on)
    WHERE r.tenant_id = ${tenantId} AND r.id = ${runId}
    ORDER BY e.id
    FOR SHARE OF e
  `;
}

async function readCompensations(
  tx: Bun.SQL,
  tenantId: string,
  employmentIds: readonly string[],
  endsOn: string
): Promise<Map<string, CalculationCompensation[]>> {
  const byPerson = new Map<string, CalculationCompensation[]>();

  if (employmentIds.length === 0) return byPerson;

  const rows = (await tx`
    SELECT id, employment_id, version, effective_from::text AS effective_from,
           pay_basis, base_amount::text AS base_amount, currency_code
    FROM awcms_hr_compensation
    WHERE tenant_id = ${tenantId} AND status = 'approved'
      AND effective_from <= ${endsOn}::date
      AND employment_id = ANY(${tx.array([...employmentIds], "uuid")}::uuid[])
    ORDER BY id
  `) as {
    id: string;
    employment_id: string;
    version: number;
    effective_from: string;
    pay_basis: CalculationCompensation["payBasis"];
    base_amount: string;
    currency_code: string;
  }[];

  for (const row of rows) {
    const list = byPerson.get(row.employment_id) ?? [];

    list.push({
      id: row.id,
      version: row.version,
      effectiveFrom: row.effective_from,
      payBasis: row.pay_basis,
      baseAmount: row.base_amount,
      currencyCode: row.currency_code
    });
    byPerson.set(row.employment_id, list);
  }

  return byPerson;
}

/** Raised when what the digest covers, or how it is written, changes. */
const INPUTS_DIGEST_VERSION = 1;

export type CalculationInputs = {
  settings: CalculationSettings | null;
  employees: Omit<CalculationEmployee, "restricted">[];
  /**
   * SHA-256 of the people, dates, terms, compensation versions and settings read. The
   * facts of a period and the currency of a run cannot change, and the rules and
   * restrictions are compared on their own.
   */
  digest: string;
};

/** What a calculation reads about `people`, and what a later step compares. */
export async function readCalculationInputs(
  tx: Bun.SQL,
  tenantId: string,
  people: readonly PersonRow[],
  endsOn: string
): Promise<CalculationInputs> {
  const stored = await getPayCalculationSettings(tx, tenantId);
  const settings =
    stored.prorationRoundingUnit === null
      ? null
      : {
          basePayCountsInGross: stored.basePayCountsInGross!,
          basePayCountsInTaxable: stored.basePayCountsInTaxable!,
          prorationRoundingUnit: stored.prorationRoundingUnit
        };
  const compensations = await readCompensations(
    tx,
    tenantId,
    people.map((person) => person.id),
    endsOn
  );
  const employees = people.map((person) => ({
    employmentId: person.id,
    profileId: person.profile_id,
    deleted: person.deleted,
    hiredOn: person.hired_on,
    terminatedOn: person.terminated_on,
    statusUndecided: person.status_undecided,
    compensations: compensations.get(person.id) ?? []
  }));

  return {
    settings,
    employees,
    digest: createHash("sha256")
      .update(JSON.stringify([INPUTS_DIGEST_VERSION, settings, employees]))
      .digest("hex")
  };
}

type StoredRule = {
  ruleSetId: string;
  ruleVersionId: string;
  deductionTypeId: string | null;
};

const ruleKey = (rule: StoredRule): string =>
  `${rule.ruleSetId}:${rule.ruleVersionId}:${rule.deductionTypeId ?? ""}`;

export type RunCalculationCheck = {
  openFindings: boolean;
  /**
   * The rules that would apply today are not the ones the run was calculated with: a
   * version was published, a set was added or retired, or a deduction type changed.
   */
  rulesChanged: boolean;
  /** A person, date, term, compensation version or setting changed since. */
  inputsChanged: boolean;
};

/**
 * What the newest calculation of a run says today. `null` for a run without a record: a
 * reversal, or lines that no route calculated. Ask under the payroll lock of the tenant,
 * which a publication and a confirmed retirement wait for.
 */
export async function checkRunCalculation(
  tx: Bun.SQL,
  tenantId: string,
  runId: string
): Promise<RunCalculationCheck | null> {
  const rows = (await tx`
    SELECT c.rules, c.inputs_digest, c.period_starts_on::text AS starts_on,
           c.period_ends_on::text AS ends_on, c.pay_date::text AS pay_date,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_run_findings f
             WHERE f.tenant_id = c.tenant_id AND f.calculation_id = c.id
           ) AS open_findings,
           c.calculation_revision = r.calculation_revision AS current
    FROM awcms_hr_payroll_run_calculations c
    JOIN awcms_hr_payroll_runs r
      ON r.tenant_id = c.tenant_id AND r.id = c.run_id
    WHERE c.tenant_id = ${tenantId} AND c.run_id = ${runId}
    ORDER BY c.attempt DESC
    LIMIT 1
  `) as {
    rules: StoredRule[];
    inputs_digest: string;
    starts_on: string;
    ends_on: string;
    pay_date: string;
    open_findings: boolean;
    current: boolean;
  }[];
  const record = rows[0];

  if (!record?.current) return null;

  const period: CalculationPeriod = {
    startsOn: record.starts_on,
    endsOn: record.ends_on,
    payDate: record.pay_date
  };
  const plan = planRules(await loadCalculationRuleSets(tx, tenantId), period);
  const before = record.rules.map(ruleKey).sort().join(",");
  const now = plan.rules
    .map(({ rule }) => ruleKey(rule))
    .sort()
    .join(",");

  const inputs = await readCalculationInputs(
    tx,
    tenantId,
    await readPeople(tx, tenantId, period.startsOn, period.endsOn, false),
    period.endsOn
  );

  return {
    inputsChanged: inputs.digest !== record.inputs_digest,
    openFindings: record.open_findings,
    rulesChanged: plan.findings.length > 0 || before !== now
  };
}

/**
 * Which of `profileIds` are restricted for a payroll run, or `null` when the question
 * could not be answered: the caller then does not go on. The savepoint keeps the
 * transaction usable, and the lock of an answer is held until the transaction ends.
 */
export async function askPayrollRestrictions(
  tx: Bun.SQL,
  tenantId: string,
  restrictions: ProcessingRestrictionPort,
  profileIds: readonly string[]
): Promise<ReadonlySet<string> | null> {
  const transaction = tx as Bun.TransactionSQL;

  try {
    const found = await transaction.savepoint((sp) =>
      restrictions.restrictedProfiles(sp, tenantId, profileIds, "payroll_run")
    );

    return new Set(found.keys());
  } catch (error) {
    const errno = (error as { errno?: unknown } | null)?.errno;

    // The class and SQLSTATE only: a driver message can echo row values.
    log("warning", "hr_payroll.restriction.unknown", {
      tenantId,
      errorName: error instanceof Error ? error.constructor.name : "unknown",
      ...(typeof errno === "string" ? { sqlstate: errno } : {})
    });

    return null;
  }
}

/** The persons the live lines of a run are about. */
export async function profilesOfRun(
  tx: Bun.SQL,
  tenantId: string,
  runId: string
): Promise<string[]> {
  const rows = (await tx`
    SELECT DISTINCT e.profile_id
    FROM awcms_hr_payroll_run_lines l
    JOIN awcms_hr_employments e
      ON e.tenant_id = l.tenant_id AND e.id = l.employment_id
    WHERE l.tenant_id = ${tenantId} AND l.run_id = ${runId}
      AND l.removed_at IS NULL
  `) as { profile_id: string }[];

  return rows.map((row) => row.profile_id);
}
