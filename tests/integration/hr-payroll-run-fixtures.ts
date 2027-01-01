/**
 * Invented people, employments and payroll runs for the run tests (Issue #957).
 *
 * Every write of a payroll table goes through the runtime role with the setting a
 * handler would set, so a test can only do what the application can do. Seeding of
 * people goes through the admin connection.
 *
 * The runtime role may not write a netting approval until a later slice of Issue #960. `allowRunWrites` gives the test database the rights those slices will
 * grant, so that the triggers and constraints are proved against the role that will meet
 * them, and `forbidRunWrites` takes them away again. The rights on runs and events are
 * granted by `sql/1400`, the INSERT of a line by `sql/1460` and its UPDATE by `sql/1530`.
 */
import { expect } from "bun:test";

import {
  assertRejected as assertRejectedByDatabase,
  getAdminSql,
  getRuntimeSql
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  readCalculationInputs,
  readPeople
} from "../../src/modules/hr-payroll/application/hr-payroll-run-calculation-inputs";

export const ACTOR_SETTING = "awcms.hr_payroll.actor_user_id";

/** Pins WHY the database refused, so a test cannot pass on an unrelated failure. */
export async function assertRejected(
  promise: Promise<unknown>,
  expected: RegExp
): Promise<void> {
  const error = await assertRejectedByDatabase(promise, String(expected));
  resetDatabaseCircuitBreakerForTests();
  const text = `${error.message} ${String((error as { errno?: unknown }).errno ?? "")}`;
  expect(text).toMatch(expected);
}

/** Runs as the runtime role; `actor` is what the handler would set, or null for nobody. */
export function asActor<T>(
  tenantId: string,
  actor: string | null,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(getRuntimeSql(), tenantId, async (tx) => {
    if (actor !== null) {
      await tx`SELECT set_config(${ACTOR_SETTING}, ${actor}, true)`;
    }

    return await fn(tx);
  });
}

/** What the next slices of Issue #960 will grant. Never a DELETE, and an UPDATE of a line only to remove it. */
const RUN_WRITES = ["INSERT ON awcms_hr_payroll_recovery_approvals"];

export async function allowRunWrites(): Promise<void> {
  for (const what of RUN_WRITES) {
    await getAdminSql().unsafe(`GRANT ${what} TO awcms_app`);
  }
}

export async function forbidRunWrites(): Promise<void> {
  for (const what of RUN_WRITES) {
    await getAdminSql().unsafe(`REVOKE ${what} FROM awcms_app`);
  }
}

export type Login = { userId: string; profileId: string; identityId: string };

let counter = 0;

async function firstId(rows: Promise<unknown>): Promise<string> {
  return ((await rows) as { id: string }[])[0]!.id;
}

export function seedProfile(tenantId: string): Promise<string> {
  counter += 1;

  return firstId(getAdminSql()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Invented Person ${counter}`})
    RETURNING id
  `);
}

export async function seedLogin(
  tenantId: string,
  profileId?: string
): Promise<Login> {
  const profile = profileId ?? (await seedProfile(tenantId));
  counter += 1;
  const identityId = await firstId(getAdminSql()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile}, ${`run-person-${counter}@example.com`}, 'x')
    RETURNING id
  `);
  const userId = await firstId(getAdminSql()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identityId}) RETURNING id
  `);

  return { userId, profileId: profile, identityId };
}

export async function shareAPrincipal(one: Login, other: Login): Promise<void> {
  counter += 1;
  const principal = await firstId(getAdminSql()`
    INSERT INTO awcms_principals (email_normalized)
    VALUES (${`run-shared-${counter}@example.com`}) RETURNING id
  `);
  await getAdminSql()`
    UPDATE awcms_identities SET principal_id = ${principal}
    WHERE id IN (${one.identityId}, ${other.identityId})
  `;
}

export async function seedEmployment(
  tenantId: string,
  values: {
    profileId?: string;
    userId?: string | null;
    hiredOn?: string;
  } = {}
): Promise<string> {
  counter += 1;
  const profileId = values.profileId ?? (await seedProfile(tenantId));

  return firstId(getAdminSql()`
    INSERT INTO awcms_hr_employments
      (tenant_id, profile_id, employee_no, hired_on, tenant_user_id)
    VALUES (${tenantId}, ${profileId}, ${`R-${counter}`},
            ${values.hiredOn ?? "2025-01-01"}::date, ${values.userId ?? null})
    RETURNING id
  `);
}

export function createPeriod(
  tenantId: string,
  actor: string,
  month: string,
  payDate = `${month}-28`
): Promise<string> {
  return asActor(tenantId, actor, (tx) =>
    firstId(tx`
      INSERT INTO awcms_hr_payroll_periods
        (tenant_id, period_key, starts_on, ends_on, pay_date)
      VALUES (${tenantId}, ${month}, ${`${month}-01`}::date,
              ${`${month}-28`}::date, ${payDate}::date)
      RETURNING id
    `)
  );
}

export function lockPeriod(
  tenantId: string,
  actor: string,
  id: string
): Promise<unknown> {
  return asActor(
    tenantId,
    actor,
    async (tx) =>
      await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${id}`
  );
}

export function setMode(
  tenantId: string,
  actor: string,
  mode: "strict" | "relaxed"
): Promise<unknown> {
  return asActor(
    tenantId,
    actor,
    async (tx) =>
      await tx`
      INSERT INTO awcms_hr_payroll_settings (tenant_id, payroll_sod_mode, reason_code)
      VALUES (${tenantId}, ${mode}, 'test')
      ON CONFLICT (tenant_id) DO UPDATE
        SET payroll_sod_mode = excluded.payroll_sod_mode, reason_code = 'test'
    `
  );
}

export function createRun(
  tenantId: string,
  actor: string | null,
  periodId: string,
  values: { kind?: string; currency?: string } = {}
): Promise<string> {
  return asActor(tenantId, actor, (tx) =>
    firstId(tx`
      INSERT INTO awcms_hr_payroll_runs (tenant_id, period_id, kind, currency_code)
      VALUES (${tenantId}, ${periodId}, ${values.kind ?? "regular"},
              ${values.currency ?? "XTS"})
      RETURNING id
    `)
  );
}

export type Line = {
  kind?: string;
  amount?: string;
  element?: string;
  basis?: string;
  deductionTypeId?: string | null;
  evidenceRef?: string | null;
  compensationId?: string | null;
  units?: string | null;
  workedMinutes?: number | null;
  ruleVersionId?: string | null;
};

export function insertLine(
  tx: Bun.TransactionSQL,
  tenantId: string,
  runId: string,
  employmentId: string,
  line: Line = {}
): Promise<string> {
  return firstId(tx`
    INSERT INTO awcms_hr_payroll_run_lines
      (tenant_id, run_id, employment_id, element_kind, element_code, amount, basis,
       deduction_type_id, evidence_ref, compensation_id, units, worked_minutes,
       rule_version_id)
    VALUES (${tenantId}, ${runId}, ${employmentId}, ${line.kind ?? "earning"},
            ${line.element ?? "base_pay"}, ${line.amount ?? "1000.0000"}::numeric,
            ${line.basis ?? "fixed"}, ${line.deductionTypeId ?? null},
            ${line.evidenceRef ?? null}, ${line.compensationId ?? null},
            ${line.units ?? null}::numeric, ${line.workedMinutes ?? null},
            ${line.ruleVersionId ?? null})
    RETURNING id
  `);
}

export function addLine(
  tenantId: string,
  actor: string | null,
  runId: string,
  employmentId: string,
  line: Line = {}
): Promise<string> {
  return asActor(tenantId, actor, (tx) =>
    insertLine(tx, tenantId, runId, employmentId, line)
  );
}

/** Removes lines the way a handler will: marks them. `which` is a condition in SQL. */
export function removeLines(
  tenantId: string,
  actor: string | null,
  which: string
): Promise<void> {
  return asActor(tenantId, actor, (tx) => removeLinesIn(tx, which));
}

export async function removeLinesIn(
  tx: Bun.TransactionSQL,
  which: string
): Promise<void> {
  const rows = (await tx.unsafe(
    `UPDATE awcms_hr_payroll_run_lines SET removed_at = now()
     WHERE removed_at IS NULL AND ${which} RETURNING id`
  )) as unknown[];
  expect(rows.length).toBeGreaterThan(0);
}

/**
 * The record a calculation leaves (`sql/1530`), which a regular run needs to be approved.
 * For a run whose lines a test wrote itself; nothing for another kind of run.
 */
export async function recordCalculation(
  tx: Bun.TransactionSQL,
  runId: string
): Promise<void> {
  const [run] = (await tx`
    SELECT r.tenant_id, p.starts_on::text AS starts_on, p.ends_on::text AS ends_on
    FROM awcms_hr_payroll_runs r
    JOIN awcms_hr_payroll_periods p
      ON p.tenant_id = r.tenant_id AND p.id = r.period_id
    WHERE r.id = ${runId} AND r.kind = 'regular'
  `) as { tenant_id: string; starts_on: string; ends_on: string }[];

  if (!run) return;

  const { digest } = await readCalculationInputs(
    tx,
    run.tenant_id,
    await readPeople(tx, run.tenant_id, run.starts_on, run.ends_on, false),
    run.ends_on
  );

  await tx`
    INSERT INTO awcms_hr_payroll_run_calculations
      (tenant_id, run_id, calculation_revision, period_starts_on, period_ends_on,
       pay_date, rules, inputs_digest)
    SELECT r.tenant_id, r.id, r.calculation_revision, p.starts_on, p.ends_on,
           p.pay_date, '[]'::jsonb, ${digest}
    FROM awcms_hr_payroll_runs r
    JOIN awcms_hr_payroll_periods p
      ON p.tenant_id = r.tenant_id AND p.id = r.period_id
    WHERE r.id = ${runId}
  `;
}

/**
 * One UPDATE of a run, `change` in SQL. Fails the test when no row was touched. With
 * `CALCULATE` it also records the calculation, as the handler does.
 */
export function move(
  tenantId: string,
  actor: string | null,
  runId: string,
  change: string
): Promise<void> {
  return asActor(tenantId, actor, async (tx) => {
    const rows = (await tx.unsafe(
      `UPDATE awcms_hr_payroll_runs SET ${change} WHERE id = '${runId}' RETURNING id`
    )) as unknown[];
    expect(rows).toHaveLength(1);
    if (change === CALCULATE) await recordCalculation(tx, runId);
  });
}

export const CALCULATE = "status = 'calculated'";
export const approve = (revision: number): string =>
  `status = 'approved', approved_revision = ${revision}`;
export const finalize = (revision: number): string =>
  `status = 'finalized', finalized_revision = ${revision}`;
export const PAY = "status = 'paid'";
export const cancel = (reason = "wrong_input"): string =>
  `status = 'cancelled', cancel_reason_code = '${reason}'`;

export function draftDeductionType(
  tenantId: string,
  actor: string | null,
  values: {
    code?: string;
    ground?: string;
    scope?: string;
    evidenceRef?: string | null;
  } = {}
): Promise<string> {
  const scope = values.scope ?? "line";

  return asActor(tenantId, actor, (tx) =>
    firstId(tx`
      INSERT INTO awcms_hr_payroll_deduction_types
        (tenant_id, code, legal_ground, evidence_scope, evidence_ref)
      VALUES (${tenantId}, ${values.code ?? "staff_loan"},
              ${values.ground ?? "Invented Act, article 1"}, ${scope},
              ${values.evidenceRef ?? (scope === "type" ? "doc:invented-1" : null)})
      RETURNING id
    `)
  );
}

export function decideDeductionType(
  tenantId: string,
  actor: string | null,
  id: string,
  status: "published" | "retired"
): Promise<unknown> {
  return asActor(
    tenantId,
    actor,
    async (tx) =>
      await tx`UPDATE awcms_hr_payroll_deduction_types SET status = ${status} WHERE id = ${id}`
  );
}
