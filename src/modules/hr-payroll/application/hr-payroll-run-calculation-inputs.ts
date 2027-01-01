/**
 * The rules a calculation reads, and the questions the later steps of a run ask about it
 * (Issue #960; `docs/awcms/hr-payroll.md` section 7.3; `sql/1530`). No amount of pay and no
 * name leaves this file.
 */
import type { ProcessingRestrictionPort } from "../../_shared/ports/processing-restriction-port";
import { log } from "../../../lib/logging/logger";
import { utcMicrosecondTextSql } from "../../_shared/keyset-pagination";
import {
  planRules,
  type CalculationPeriod,
  type CalculationRuleSet
} from "../domain/hr-payroll-run-calculation";
import type {
  PayRuleCalculationKind,
  PayRuleRoundingMode,
  PayRuleSelectionBasis,
  PayRuleVersion,
  PayRuleElementKind,
  PayRuleBase
} from "../domain/hr-payroll-pay-rules";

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
    SELECT c.rules, c.period_starts_on::text AS starts_on,
           c.period_ends_on::text AS ends_on, c.pay_date::text AS pay_date,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_run_findings f
             WHERE f.tenant_id = c.tenant_id AND f.calculation_id = c.id
           ) AS open_findings
    FROM awcms_hr_payroll_run_calculations c
    WHERE c.tenant_id = ${tenantId} AND c.run_id = ${runId}
    ORDER BY c.attempt DESC
    LIMIT 1
  `) as {
    rules: StoredRule[];
    starts_on: string;
    ends_on: string;
    pay_date: string;
    open_findings: boolean;
  }[];
  const record = rows[0];

  if (!record) return null;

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

  return {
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
