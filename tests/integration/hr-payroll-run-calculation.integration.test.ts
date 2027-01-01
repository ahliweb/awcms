/**
 * The calculation of a regular run against a real PostgreSQL, as the runtime role with
 * FORCE RLS (Issue #960, `sql/1530`). The arithmetic is proved without a database in
 * `tests/hr-payroll-run-calculation.test.ts`; here: what is read and written, what holds
 * an approval and a finalization, and that the record cannot be changed.
 *
 * Every person, amount and rule is invented. Gated on `DATABASE_URL`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  addLine,
  approve,
  asActor,
  assertRejected,
  createPeriod,
  createRun,
  move,
  seedEmployment,
  seedLogin,
  type Login
} from "./hr-payroll-run-fixtures";
import {
  calculateRegularRun,
  getRunCalculation
} from "../../src/modules/hr-payroll/application/hr-payroll-run-calculation-store";
import { takeRunStep } from "../../src/modules/hr-payroll/application/hr-payroll-run-lifecycle-store";
import type { ProcessingRestrictionPort } from "../../src/modules/_shared/ports/processing-restriction-port";

const TENANT_A = "a9600000-0000-4000-8000-00000000001a";
const TENANT_B = "a9600000-0000-4000-8000-00000000001b";
const SALARY = "7654321.0000";

const nobodyRestricted: ProcessingRestrictionPort = {
  restrictedProfiles: async () => new Map()
};
const everybodyRestricted: ProcessingRestrictionPort = {
  restrictedProfiles: async (_tx, _tenant, profiles) =>
    new Map(profiles.map((profile) => [profile, crypto.randomUUID()]))
};
const noAnswer: ProcessingRestrictionPort = {
  restrictedProfiles: async () => {
    throw new Error("invented outage");
  }
};

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll: the calculation of a regular run (Issue #960)", () => {
  let preparer: Login;
  let approver: Login;
  let payer: Login;
  let period: string;
  let employee: string;

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'calc-a', 'Calc A'), (${TENANT_B}, 'calc-b', 'Calc B')
    `;
    preparer = await seedLogin(TENANT_A);
    approver = await seedLogin(TENANT_A);
    payer = await seedLogin(TENANT_A);
    // The fixture ends a period on the 28th, which is one month in a common February.
    period = await createPeriod(TENANT_A, preparer.userId, "2099-02");
    employee = await seedEmployment(TENANT_A);
  });

  async function pay(employmentId: string, amount = SALARY): Promise<void> {
    const id = await asActor(TENANT_A, preparer.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_compensation
          (tenant_id, employment_id, effective_from, pay_basis, base_amount,
           currency_code, reason_code)
        VALUES (${TENANT_A}, ${employmentId}, '2025-01-01', 'monthly',
                ${amount}::numeric, 'XTS', 'correction')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });

    await asActor(
      TENANT_A,
      approver.userId,
      async (tx) =>
        await tx`UPDATE awcms_hr_compensation SET status = 'approved' WHERE id = ${id}`
    );
  }

  const settings = () =>
    asActor(
      TENANT_A,
      preparer.userId,
      async (tx) =>
        await tx`
          INSERT INTO awcms_hr_pay_calculation_settings
            (tenant_id, base_pay_counts_in_gross, base_pay_counts_in_taxable,
             proration_rounding_unit)
          VALUES (${TENANT_A}, true, true, 1)
        `
    );

  async function publishedRule(code: string, amount: string): Promise<void> {
    const version = await asActor(TENANT_A, preparer.userId, async (tx) => {
      const sets = (await tx`
        INSERT INTO awcms_hr_pay_rule_sets
          (tenant_id, code, selection_basis, element_kind, element_code,
           counts_in_gross, counts_in_taxable)
        VALUES (${TENANT_A}, ${code}, 'work_period', 'earning', ${code}, true, true)
        RETURNING id
      `) as { id: string }[];
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_versions
          (tenant_id, rule_set_id, calculation_kind, parameters,
           result_rounding_mode, result_rounding_unit, effective_from, citation)
        VALUES (${TENANT_A}, ${sets[0]!.id}, 'fixed', ${{ amount }}::jsonb,
                'half_up', 1, '2025-01-01', 'Invented clause 1')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });

    await asActor(
      TENANT_A,
      approver.userId,
      async (tx) =>
        await tx`
          INSERT INTO awcms_hr_payroll_rule_publications
            (tenant_id, rule_version_id, draft_revision, run_decisions)
          SELECT ${TENANT_A}, id, revision, '[]'::jsonb
          FROM awcms_hr_pay_rule_versions WHERE id = ${version}
        `
    );
  }

  const calculate = (
    runId: string,
    restrictions = nobodyRestricted,
    actor = preparer
  ) =>
    asActor(TENANT_A, null, (tx) =>
      calculateRegularRun(
        tx,
        TENANT_A,
        { actorTenantUserId: actor.userId },
        runId,
        restrictions
      )
    );

  const step = (
    runId: string,
    to: "approved" | "finalized",
    revision: number,
    restrictions = nobodyRestricted
  ) =>
    asActor(TENANT_A, null, (tx) =>
      takeRunStep(
        tx,
        TENANT_A,
        { actorTenantUserId: approver.userId },
        runId,
        to,
        revision,
        restrictions
      )
    );

  const read = (runId: string, tenant = TENANT_A) =>
    asActor(tenant, null, (tx) => getRunCalculation(tx, tenant, runId));

  const findingCodes = async (runId: string) =>
    (await read(runId))!.calculation!.findings.map((finding) => finding.code);

  const liveLines = async (runId: string) =>
    (await getAdminSql()`
      SELECT element_code, amount::text AS amount, basis
      FROM awcms_hr_payroll_run_lines
      WHERE run_id = ${runId} AND removed_at IS NULL
      ORDER BY element_code
    `) as { element_code: string; amount: string; basis: string }[];

  test("without settings there is a finding, no line and nothing to approve", async () => {
    await pay(employee);
    const run = await createRun(TENANT_A, preparer.userId, period);
    const result = await calculate(run);

    expect(result).toMatchObject({ outcome: "ok", hasFindings: true });
    expect(await findingCodes(run)).toEqual(["calculation_settings_missing"]);
    expect(await liveLines(run)).toEqual([]);
    expect(await step(run, "approved", 0)).toMatchObject({
      outcome: "invalid_state",
      status: "draft"
    });
  });

  test("base pay and the published earnings are written, again on a recalculation, and approved", async () => {
    await settings();
    await pay(employee);
    await publishedRule("allowance", "1000");
    const run = await createRun(TENANT_A, preparer.userId, period);

    expect(await calculate(run)).toMatchObject({
      outcome: "ok",
      hasFindings: false,
      run: { status: "calculated", calculationRevision: 1 }
    });
    expect(await calculate(run)).toMatchObject({
      outcome: "ok",
      run: { calculationRevision: 2 }
    });
    expect(await liveLines(run)).toEqual([
      { element_code: "allowance", amount: "1000.0000", basis: "rule" },
      { element_code: "base_pay", amount: SALARY, basis: "compensation" }
    ]);
    const record = (await read(run))!.calculation!;
    expect(record.attempt).toBe(2);
    expect(record.rules.map((rule) => rule.elementCode)).toEqual(["allowance"]);
    expect(record.settings).toMatchObject({ prorationRoundingUnit: "1" });

    expect(await step(run, "approved", 2)).toMatchObject({ outcome: "ok" });
    expect(await calculate(run)).toMatchObject({ outcome: "invalid_state" });

    // Neither the audit trail nor the event log holds a figure.
    const trail = (await getAdminSql()`
      SELECT row_to_json(a)::text AS text FROM awcms_audit_events a
      WHERE tenant_id = ${TENANT_A}
    `) as { text: string }[];
    expect(trail.map((row) => row.text).join("")).not.toContain("7654321");
  });

  test("a person who cannot be calculated holds the approval, also against plain SQL", async () => {
    await settings();
    await pay(employee);
    await seedEmployment(TENANT_A);
    const run = await createRun(TENANT_A, preparer.userId, period);

    expect(await calculate(run)).toMatchObject({
      outcome: "ok",
      hasFindings: true,
      run: { status: "calculated" }
    });
    expect(await findingCodes(run)).toEqual(["compensation_missing"]);
    expect(await liveLines(run)).toHaveLength(1);
    expect(await step(run, "approved", 1)).toEqual({
      outcome: "refused",
      reason: "open_findings"
    });
    await assertRejected(
      move(TENANT_A, approver.userId, run, approve(1)),
      /open findings/
    );
  });

  test("a rule published after the calculation holds the approval and the finalization", async () => {
    await settings();
    await pay(employee);
    const run = await createRun(TENANT_A, preparer.userId, period);
    await calculate(run);
    await publishedRule("first", "10");

    expect(await step(run, "approved", 1)).toEqual({
      outcome: "refused",
      reason: "rules_changed"
    });

    await calculate(run);
    expect(await step(run, "approved", 2)).toMatchObject({ outcome: "ok" });
    await publishedRule("second", "10");
    expect(await step(run, "finalized", 2)).toEqual({
      outcome: "refused",
      reason: "rules_changed"
    });
  });

  test("a restriction holds the person, then the approval; no answer stops the calculation", async () => {
    await settings();
    await pay(employee);
    const run = await createRun(TENANT_A, preparer.userId, period);

    expect(await calculate(run, noAnswer)).toEqual({
      outcome: "refused",
      reason: "restriction_unknown"
    });
    expect((await read(run))!.calculation).toBeNull();

    await calculate(run, everybodyRestricted);
    expect(await findingCodes(run)).toEqual(["processing_restricted"]);
    expect(await liveLines(run)).toEqual([]);

    await calculate(run);
    expect(await step(run, "approved", 1, everybodyRestricted)).toEqual({
      outcome: "refused",
      reason: "processing_restricted"
    });
  });

  test("nobody calculates a run that pays them, and an off-cycle run is not calculated", async () => {
    await settings();
    const own = await seedEmployment(TENANT_A, {
      profileId: payer.profileId,
      userId: payer.userId
    });
    await pay(own);
    await pay(employee);
    const run = await createRun(TENANT_A, preparer.userId, period);

    expect(await calculate(run, nobodyRestricted, payer)).toEqual({
      outcome: "refused",
      reason: "own_pay"
    });
    expect(await liveLines(run)).toEqual([]);

    const extra = await createRun(TENANT_A, preparer.userId, period, {
      kind: "off_cycle"
    });
    expect(await calculate(extra)).toEqual({
      outcome: "refused",
      reason: "calculation_not_available"
    });
  });

  /** A term from `from` on; the open one is closed on that day, as the handler does. */
  async function appendTerm(
    sql: Bun.SQL,
    employmentId: string,
    status: "active" | "on_leave" | "terminated",
    from: string
  ): Promise<void> {
    await sql`
      UPDATE awcms_hr_employment_terms SET effective_to = ${from}::date
      WHERE employment_id = ${employmentId} AND effective_to IS NULL
    `;
    await sql`
      INSERT INTO awcms_hr_employment_terms
        (tenant_id, employment_id, effective_from, status, employment_type, job_title)
      VALUES (${TENANT_A}, ${employmentId}, ${from}::date, ${status}, 'permanent',
              'Invented title')
    `;
  }

  /** A calculated run that pays `employee`, with no finding. */
  async function calculatedRun(): Promise<string> {
    await settings();
    await pay(employee);
    const id = await createRun(TENANT_A, preparer.userId, period);
    expect(await calculate(id)).toMatchObject({
      outcome: "ok",
      hasFindings: false
    });

    return id;
  }

  test("inputs that changed hold the approval until a recalculation", async () => {
    const run = await calculatedRun();
    await appendTerm(getAdminSql(), employee, "terminated", "2099-02-14");

    expect(await step(run, "approved", 1)).toEqual({
      outcome: "refused",
      reason: "inputs_changed"
    });
    await calculate(run);
    // 14 of 28 days, the termination date included: 3827160.5, half up.
    expect(await liveLines(run)).toEqual([
      {
        element_code: "base_pay",
        amount: "3827161.0000",
        basis: "calendar_days"
      }
    ]);
    expect(await step(run, "approved", 2)).toMatchObject({ outcome: "ok" });

    await asActor(
      TENANT_A,
      preparer.userId,
      async (tx) =>
        await tx`
          UPDATE awcms_hr_pay_calculation_settings SET proration_rounding_unit = 100
        `
    );
    expect(await step(run, "finalized", 2)).toEqual({
      outcome: "refused",
      reason: "inputs_changed"
    });
  });

  test("a second employment and a removed one are findings", async () => {
    await settings();
    await pay(employee);
    const [header] = (await getAdminSql()`
      SELECT profile_id FROM awcms_hr_employments WHERE id = ${employee}
    `) as { profile_id: string }[];
    await appendTerm(getAdminSql(), employee, "terminated", "2099-02-14");
    await seedEmployment(TENANT_A, {
      profileId: header!.profile_id,
      hiredOn: "2099-02-15"
    });
    const removed = await seedEmployment(TENANT_A);
    await getAdminSql()`
      UPDATE awcms_hr_employments SET deleted_at = now() WHERE id = ${removed}
    `;
    const run = await createRun(TENANT_A, preparer.userId, period);
    await calculate(run);

    expect((await findingCodes(run)).sort()).toEqual([
      "employment_deleted",
      "multiple_employments",
      "multiple_employments"
    ]);
    expect(await liveLines(run)).toEqual([]);
  });

  test("a leave committed while the calculation waits for the employment is read", async () => {
    await settings();
    await pay(employee);
    const run = await createRun(TENANT_A, preparer.userId, period);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const writer = getAdminSql().begin(async (tx) => {
      await tx`SELECT 1 FROM awcms_hr_employments WHERE id = ${employee} FOR UPDATE`;
      locked();
      await held;
      await appendTerm(tx, employee, "on_leave", "2099-02-10");
    });

    await taken;
    const calculation = calculate(run);
    await Bun.sleep(500);
    release();
    await writer;
    await calculation;

    expect(await findingCodes(run)).toEqual(["employment_status_undecided"]);
  });

  test("a regular run without the record of its calculation is not approved", async () => {
    await pay(employee);
    const run = await createRun(TENANT_A, preparer.userId, period);
    await addLine(TENANT_A, preparer.userId, run, employee);
    await asActor(
      TENANT_A,
      preparer.userId,
      async (tx) =>
        await tx`UPDATE awcms_hr_payroll_runs SET status = 'calculated' WHERE id = ${run}`
    );

    expect(await step(run, "approved", 1)).toEqual({
      outcome: "refused",
      reason: "calculation_record_missing"
    });
    await assertRejected(
      move(TENANT_A, approver.userId, run, approve(1)),
      /no record of its current calculation/
    );
  });

  test("the record is append-only and another tenant sees none of it", async () => {
    const run = await createRun(TENANT_A, preparer.userId, period);
    await calculate(run);

    for (const table of [
      "awcms_hr_payroll_run_calculations",
      "awcms_hr_payroll_run_findings"
    ]) {
      await assertRejected(
        asActor(TENANT_A, preparer.userId, (tx) =>
          tx.unsafe(`DELETE FROM ${table}`)
        ),
        /permission denied|42501/
      );
      await assertRejected(
        getAdminSql().unsafe(`DELETE FROM ${table}`) as Promise<unknown>,
        /append-only|never changed or deleted/
      );
      const seen = await asActor(TENANT_B, null, async (tx) =>
        tx.unsafe(`SELECT id FROM ${table}`)
      );
      expect(seen).toHaveLength(0);
    }

    expect(await read(run, TENANT_B)).toBeNull();
  });
});
