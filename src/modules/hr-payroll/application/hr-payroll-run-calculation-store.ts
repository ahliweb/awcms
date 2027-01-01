/**
 * The calculation of a regular payroll run, and the read of what it found (Issue #960;
 * `docs/awcms/hr-payroll.md` section 7.3). The arithmetic is in
 * `domain/hr-payroll-run-calculation.ts`; this file reads its inputs and writes what came
 * out, in one transaction, under the run row and then the payroll lock of the tenant.
 *
 * Pay is read here and written back to the lines of the run. It reaches no return value of
 * the calculation, no audit row and no log line.
 *
 * `getRunCalculation` names people: its one caller records the sensitive read.
 */
import type { ProcessingRestrictionPort } from "../../_shared/ports/processing-restriction-port";
import {
  calculateRegularPayroll,
  MAX_RUN_CALCULATIONS,
  MAX_RUN_EMPLOYEES,
  MAX_RUN_LINES,
  type AppliedRule,
  type CalculationResult,
  type PayrollFindingCode
} from "../domain/hr-payroll-run-calculation";
import {
  lockPayrollTenant,
  setPayrollActor,
  type PayrollActor
} from "./hr-payroll-actor";
import {
  askPayrollRestrictions,
  loadCalculationRuleSets,
  readCalculationInputs,
  readPeople,
  type PersonRow
} from "./hr-payroll-run-calculation-inputs";
import {
  auditRunStep,
  lockRun,
  STATE_COLUMNS,
  toState,
  type RunRefusalReason,
  type RunResult,
  type StateRow
} from "./hr-payroll-run-lifecycle-store";

const refuse = (reason: RunRefusalReason): RunResult => ({
  outcome: "refused",
  reason
});

type PeriodRow = {
  status: string;
  starts_on: string;
  ends_on: string;
  pay_date: string;
  other_run: boolean;
  paid_reversed: boolean;
  calculations: number;
};

/** Whether the actor is a person this calculation would pay, also under another login. */
async function paysActor(
  tx: Bun.SQL,
  tenantId: string,
  actorId: string,
  runId: string,
  employmentIds: readonly string[]
): Promise<boolean> {
  const rows = (await tx`
    SELECT awcms_hr_payroll_run_pays(${tenantId}::uuid, ${runId}::uuid, ${actorId}::uuid)
           OR EXISTS (
             SELECT 1 FROM awcms_hr_employments e
             WHERE e.tenant_id = ${tenantId}
               AND e.id = ANY(${tx.array([...employmentIds], "uuid")}::uuid[])
               AND awcms_hr_payroll_is_payee(e.tenant_id, ${actorId}::uuid, e.id)
           ) AS pays
  `) as { pays: boolean }[];

  return rows[0]!.pays;
}

async function writeLines(
  tx: Bun.SQL,
  tenantId: string,
  runId: string,
  lines: CalculationResult["lines"]
): Promise<void> {
  await tx`
    UPDATE awcms_hr_payroll_run_lines SET removed_at = now()
    WHERE tenant_id = ${tenantId} AND run_id = ${runId} AND removed_at IS NULL
  `;
  await tx`
    INSERT INTO awcms_hr_payroll_run_lines
      (tenant_id, run_id, employment_id, element_kind, element_code, amount, basis,
       units, compensation_id, deduction_type_id, rule_version_id)
    SELECT ${tenantId}::uuid, ${runId}::uuid, l."employmentId", l."elementKind",
           l."elementCode", l.amount::numeric, l.basis, l.units,
           l."compensationId", l."deductionTypeId", l."ruleVersionId"
    FROM jsonb_to_recordset(${lines}::jsonb) AS l(
      "employmentId" uuid, "elementKind" text, "elementCode" text, amount text,
      basis text, units numeric, "compensationId" uuid, "deductionTypeId" uuid,
      "ruleVersionId" uuid)
  `;
}

export type RegularCalculationResult =
  | (Extract<RunResult, { outcome: "ok" }> & { hasFindings: boolean })
  | Exclude<RunResult, { outcome: "ok" }>;

/**
 * Calculates a draft or calculated regular run, again if need be. A run whose rules or
 * settings are not certain, or in which nobody can be paid, gets findings and no new
 * line: it keeps its state and its revision. A person with a finding gets no line. A run
 * with a finding is not approved (`sql/1530`).
 */
export async function calculateRegularRun(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  restrictions: ProcessingRestrictionPort
): Promise<RegularCalculationResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  const current = await lockRun(tx, tenantId, id);

  if (!current) return { outcome: "not_found" };
  const no = (reason: RunRefusalReason) =>
    refuse(reason) as Exclude<RunResult, { outcome: "ok" }>;

  if (current.kind !== "regular") return no("calculation_not_available");
  if (current.status !== "draft" && current.status !== "calculated") {
    return { outcome: "invalid_state", status: current.status };
  }

  // The persons are locked before the employments and the tenant, as a step does.
  const [span] = (await tx`
    SELECT starts_on::text AS starts_on, ends_on::text AS ends_on
    FROM awcms_hr_payroll_periods
    WHERE tenant_id = ${tenantId} AND id = ${current.periodId}
  `) as { starts_on: string; ends_on: string }[];
  const ask = async (people: readonly PersonRow[]) =>
    askPayrollRestrictions(
      tx,
      tenantId,
      restrictions,
      people.map((person) => person.profile_id)
    );
  const seen = await readPeople(
    tx,
    tenantId,
    span!.starts_on,
    span!.ends_on,
    false
  );

  if (seen.length > MAX_RUN_EMPLOYEES) return no("run_too_large");

  const first = await ask(seen);

  if (!first) return no("restriction_unknown");

  const people = await readPeople(
    tx,
    tenantId,
    span!.starts_on,
    span!.ends_on,
    true
  );

  if (people.length > MAX_RUN_EMPLOYEES) return no("run_too_large");

  const asked = new Set(seen.map((person) => person.profile_id));
  const late = await ask(
    people.filter((person) => !asked.has(person.profile_id))
  );

  if (!late) return no("restriction_unknown");

  await lockPayrollTenant(tx, tenantId, "exclusive");

  const [period] = (await tx`
    SELECT p.status, p.starts_on::text AS starts_on, p.ends_on::text AS ends_on,
           p.pay_date::text AS pay_date,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs o
             WHERE o.tenant_id = p.tenant_id AND o.period_id = p.id
               AND o.id <> ${id} AND o.kind = 'regular'
               AND o.status IN ('calculated', 'approved', 'finalized', 'paid')
           ) AS other_run,
           EXISTS (
             SELECT 1 FROM awcms_hr_payroll_runs o
             WHERE o.tenant_id = p.tenant_id AND o.period_id = p.id
               AND o.kind = 'regular' AND o.status = 'reversed'
               AND o.paid_by IS NOT NULL
           ) AS paid_reversed,
           (SELECT count(*)::int FROM awcms_hr_payroll_run_calculations c
             WHERE c.tenant_id = p.tenant_id AND c.run_id = ${id}) AS calculations
    FROM awcms_hr_payroll_periods p
    WHERE p.tenant_id = ${tenantId} AND p.id = ${current.periodId}
  `) as PeriodRow[];

  if (period!.status !== "open") return no("period_not_open");
  if (period!.other_run) return no("other_regular_run");
  // Paying such a period again nets the claim; the replacement run is not built.
  if (period!.paid_reversed) return no("replacement_not_built");
  if (period!.calculations >= MAX_RUN_CALCULATIONS) {
    return no("calculation_limit");
  }

  const { settings, employees, digest } = await readCalculationInputs(
    tx,
    tenantId,
    people,
    period!.ends_on
  );
  const result = calculateRegularPayroll({
    period: {
      startsOn: period!.starts_on,
      endsOn: period!.ends_on,
      payDate: period!.pay_date
    },
    currencyCode: current.currencyCode,
    settings,
    sets: await loadCalculationRuleSets(tx, tenantId),
    employees: employees.map((employee) => ({
      ...employee,
      restricted: first.has(employee.profileId) || late.has(employee.profileId)
    }))
  });

  if (result.lines.length > MAX_RUN_LINES) return no("run_too_large");

  // Nobody calculates a run that pays them (PS-01); the line guard says the same.
  if (
    result.lines.length > 0 &&
    (await paysActor(
      tx,
      tenantId,
      actor.actorTenantUserId,
      id,
      result.lines.map((line) => line.employmentId)
    ))
  ) {
    return no("own_pay");
  }

  let run = current;

  // Without a line the run keeps what it had; the findings hold its approval.
  if (result.lines.length > 0) {
    await writeLines(tx, tenantId, id, result.lines);
    const rows = (await tx`
      UPDATE awcms_hr_payroll_runs SET status = 'calculated'
      WHERE tenant_id = ${tenantId} AND id = ${id}
      RETURNING ${tx.unsafe(STATE_COLUMNS)}
    `) as StateRow[];
    run = toState(rows[0]!);
  }

  const [calculation] = (await tx`
    INSERT INTO awcms_hr_payroll_run_calculations
      (tenant_id, run_id, calculation_revision, base_pay_counts_in_gross,
       base_pay_counts_in_taxable, proration_rounding_unit, period_starts_on,
       period_ends_on, pay_date, rules, inputs_digest)
    VALUES (${tenantId}, ${id}, ${run.calculationRevision},
            ${settings?.basePayCountsInGross ?? null},
            ${settings?.basePayCountsInTaxable ?? null},
            ${settings?.prorationRoundingUnit ?? null}::numeric,
            ${period!.starts_on}::date, ${period!.ends_on}::date,
            ${period!.pay_date}::date, ${result.rules}::jsonb,
            ${digest})
    RETURNING id
  `) as { id: string }[];

  await tx`
    INSERT INTO awcms_hr_payroll_run_findings
      (tenant_id, calculation_id, employment_id, rule_set_id, code)
    SELECT ${tenantId}::uuid, ${calculation!.id}::uuid, f."employmentId",
           f."ruleSetId", f.code
    FROM jsonb_to_recordset(${result.findings}::jsonb) AS f(
      code text, "employmentId" uuid, "ruleSetId" uuid)
  `;
  await auditRunStep(tx, tenantId, actor, "calculated", run, {
    linesWritten: result.lines.length > 0 ? "yes" : "no",
    findingCodes: [...new Set(result.findings.map((f) => f.code))]
      .sort()
      .join(",")
  });

  return { outcome: "ok", run, hasFindings: result.findings.length > 0 };
}

// The read --------------------------------------------------------------------

export type RunCalculation = {
  attempt: number;
  calculationRevision: number;
  calculatedAt: string;
  calculatedBy: string;
  settings: {
    basePayCountsInGross: boolean;
    basePayCountsInTaxable: boolean;
    prorationRoundingUnit: string;
  } | null;
  period: { startsOn: string; endsOn: string; payDate: string };
  rules: AppliedRule[];
  findings: {
    id: string;
    code: PayrollFindingCode;
    employmentId: string | null;
    ruleSetId: string | null;
  }[];
};

/**
 * The newest calculation of a run with its open findings, or `calculation: null` when the
 * run has none. `null` when the run does not exist. At most one record and, by the bounds
 * of a calculation, a bounded list.
 */
export async function getRunCalculation(
  tx: Bun.SQL,
  tenantId: string,
  runId: string
): Promise<{ calculation: RunCalculation | null } | null> {
  const runs = (await tx`
    SELECT 1 FROM awcms_hr_payroll_runs
    WHERE tenant_id = ${tenantId} AND id = ${runId}
  `) as unknown[];

  if (runs.length === 0) return null;

  const [row] = (await tx`
    SELECT id, attempt, calculation_revision::text AS calculation_revision,
           created_at, created_by, base_pay_counts_in_gross,
           base_pay_counts_in_taxable,
           trim_scale(proration_rounding_unit)::text AS unit,
           period_starts_on::text AS starts_on, period_ends_on::text AS ends_on,
           pay_date::text AS pay_date, rules
    FROM awcms_hr_payroll_run_calculations
    WHERE tenant_id = ${tenantId} AND run_id = ${runId}
    ORDER BY attempt DESC
    LIMIT 1
  `) as {
    id: string;
    attempt: number;
    calculation_revision: string;
    created_at: Date;
    created_by: string;
    base_pay_counts_in_gross: boolean | null;
    base_pay_counts_in_taxable: boolean | null;
    unit: string | null;
    starts_on: string;
    ends_on: string;
    pay_date: string;
    rules: AppliedRule[];
  }[];

  if (!row) return { calculation: null };

  const findings = (await tx`
    SELECT id, code, employment_id, rule_set_id
    FROM awcms_hr_payroll_run_findings
    WHERE tenant_id = ${tenantId} AND calculation_id = ${row.id}
    ORDER BY employment_id NULLS FIRST, code, id
  `) as {
    id: string;
    code: PayrollFindingCode;
    employment_id: string | null;
    rule_set_id: string | null;
  }[];

  return {
    calculation: {
      attempt: row.attempt,
      calculationRevision: Number(row.calculation_revision),
      calculatedAt: row.created_at.toISOString(),
      calculatedBy: row.created_by,
      settings:
        row.unit === null
          ? null
          : {
              basePayCountsInGross: row.base_pay_counts_in_gross!,
              basePayCountsInTaxable: row.base_pay_counts_in_taxable!,
              prorationRoundingUnit: row.unit
            },
      period: {
        startsOn: row.starts_on,
        endsOn: row.ends_on,
        payDate: row.pay_date
      },
      rules: row.rules,
      findings: findings.map((finding) => ({
        id: finding.id,
        code: finding.code,
        employmentId: finding.employment_id,
        ruleSetId: finding.rule_set_id
      }))
    }
  };
}
