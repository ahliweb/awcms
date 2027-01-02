/**
 * What the database decides about payslips, against a real PostgreSQL as the
 * least-privilege runtime role (Issue #961, `sql/2000`;
 * docs/awcms/hr-payroll.md section 7.6).
 *
 *   * a reversal derives no payslip, and a run reversed before it was paid is
 *     never released;
 *   * the totals carry deductions and overpayments set off, and the employee
 *     sees what is still open of a claim;
 *   * release, acknowledgement, a note and an INSERT are refused where the run,
 *     the reader or the payslip does not allow them;
 *   * another tenant sees no row.
 *
 * Every person, amount and clause is invented. Gated on `DATABASE_URL`.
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
  allowRunWrites,
  approve,
  asActor,
  assertRejected,
  CALCULATE,
  createPeriod,
  createRun,
  decideDeductionType,
  draftDeductionType,
  finalize,
  forbidRunWrites,
  move,
  PAY,
  seedEmployment,
  seedLogin,
  type Line,
  type Login
} from "./hr-payroll-run-fixtures";
import {
  getOwnPayslip,
  listOwnPayslips
} from "../../src/modules/hr-payroll/application/hr-payroll-payslip-store";

const TENANT = "a9610000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a9610000-0000-4000-8000-00000000000b";

type Slip = {
  id: string;
  run_id: string;
  gross: string;
  deductions: string;
  recoveries: string;
  net: string;
  released: boolean;
  acknowledged: boolean;
};

async function firstId(rows: Promise<unknown>): Promise<string> {
  return ((await rows) as { id: string }[])[0]!.id;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll payslips in the database (Issue #961)", () => {
  // Alice prepares, Bob approves, Carol pays, Dave asks for reversals, and Erin
  // is the employee who is paid.
  let alice: Login;
  let bob: Login;
  let carol: Login;
  let dave: Login;
  let erin: Login;
  let january: string;
  let february: string;
  let employee: string;

  beforeAll(async () => {
    await setupIntegrationDatabase();
    await allowRunWrites();
  });

  afterAll(async () => {
    await forbidRunWrites();
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'slip-a', 'Slip A'), (${OTHER_TENANT}, 'slip-b', 'Slip B')
    `;
    alice = await seedLogin(TENANT);
    bob = await seedLogin(TENANT);
    carol = await seedLogin(TENANT);
    dave = await seedLogin(TENANT);
    erin = await seedLogin(TENANT);
    january = await createPeriod(TENANT, alice.userId, "2099-01");
    february = await createPeriod(TENANT, alice.userId, "2099-02");
    employee = await seedEmployment(TENANT, {
      profileId: erin.profileId,
      userId: erin.userId
    });
  });

  type Reached = "draft" | "finalized" | "paid";

  async function advance(run: string, to: Reached): Promise<string> {
    const steps: [string, string, string][] = [
      ["calculated", alice.userId, CALCULATE],
      ["approved", bob.userId, approve(1)],
      ["finalized", bob.userId, finalize(1)],
      ["paid", carol.userId, PAY]
    ];

    for (const [reached, actor, change] of steps) {
      if (to === "draft") return run;
      await move(TENANT, actor, run, change);
      if (reached === to) return run;
    }

    throw new Error(`unreachable: ${to}`);
  }

  async function runOf(
    amount: string,
    to: Reached,
    options: { period?: string; lines?: Line[] } = {}
  ): Promise<string> {
    const run = await createRun(
      TENANT,
      alice.userId,
      options.period ?? january
    );

    await addLine(TENANT, alice.userId, run, employee, { amount });

    for (const line of options.lines ?? []) {
      await addLine(TENANT, alice.userId, run, employee, line);
    }

    return await advance(run, to);
  }

  /** A finalized reversal of `original`, with the claim a handler would write. */
  async function reverse(original: string, claim?: string): Promise<string> {
    const reversal = await asActor(TENANT, dave.userId, (tx) =>
      firstId(tx`
        INSERT INTO awcms_hr_payroll_runs
          (tenant_id, period_id, kind, currency_code, reverses_run_id)
        VALUES (${TENANT}, ${january}, 'reversal', 'XTS', ${original})
        RETURNING id`)
    );

    await asActor(TENANT, alice.userId, async (tx) => {
      await tx`
        INSERT INTO awcms_hr_payroll_run_lines
          (tenant_id, run_id, employment_id, element_kind, element_code, amount,
           basis, reverses_line_id)
        SELECT tenant_id, ${reversal}::uuid, employment_id, element_kind,
               element_code, -amount, basis, id
        FROM awcms_hr_payroll_run_lines
        WHERE tenant_id = ${TENANT} AND run_id = ${original}
          AND removed_at IS NULL`;

      if (claim !== undefined) {
        await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, element_kind, element_code,
             amount, basis)
          VALUES (${TENANT}, ${reversal}, ${employee}, 'recovery',
                  'overpayment', ${claim}::numeric, 'original_net')`;
      }
    });

    return await advance(reversal, "finalized");
  }

  /**
   * Every payslip, as a plain array: on the result array of `Bun.SQL` itself,
   * `toMatchObject` does not match the rows partially.
   */
  async function slips(): Promise<Slip[]> {
    const rows = (await getAdminSql()`
      SELECT id, run_id, gross_total::text AS gross,
             deduction_total::text AS deductions,
             recovery_total::text AS recoveries, net_total::text AS net,
             released_at IS NOT NULL AS released,
             acknowledged_at IS NOT NULL AS acknowledged
      FROM awcms_hr_payslips ORDER BY derived_at, id`) as Slip[];

    return [...rows];
  }

  const ownList = () =>
    asActor(TENANT, erin.userId, (tx) =>
      listOwnPayslips(tx, TENANT, erin.userId)
    );

  /** One UPDATE of every payslip as the runtime role, by `actor`. */
  const stamp = (actor: string, column: "released_at" | "acknowledged_at") =>
    asActor(TENANT, actor, async (tx) => {
      await tx.unsafe(`UPDATE awcms_hr_payslips SET ${column} = now()`);
    });

  test("a reversal derives no payslip, and the paid one stays and says it was reversed", async () => {
    const original = await runOf("1000", "paid");
    const before = await slips();
    const reversal = await reverse(original, "-1000");
    const after = await slips();

    expect(before).toHaveLength(1);
    expect(after).toEqual(before);
    expect(after.filter((slip) => slip.run_id === reversal)).toEqual([]);
    expect((await ownList()).payslips.map((slip) => slip.runReversed)).toEqual([
      true
    ]);
  });

  test("a run that was finalized and then reversed is never released", async () => {
    const original = await runOf("1000", "finalized");

    expect(await slips()).toMatchObject([{ released: false }]);
    await reverse(original);

    await assertRejected(
      move(TENANT, carol.userId, original, PAY),
      /reversed -> paid is not a permitted transition/
    );
    await assertRejected(
      stamp(bob.userId, "released_at"),
      /released once, by recording the payment/
    );
    expect(await slips()).toMatchObject([
      { run_id: original, released: false }
    ]);
    expect((await ownList()).payslips).toEqual([]);
  });

  test("deductions and an overpayment set off are in the totals, and the claim shows what is still open", async () => {
    const first = await runOf("1000", "paid");
    const reversal = await reverse(first, "-1000");
    const claim = await firstId(getAdminSql()`
      SELECT id FROM awcms_hr_payroll_run_lines
      WHERE run_id = ${reversal} AND element_kind = 'recovery'
        AND reverses_line_id IS NULL`);
    const type = await draftDeductionType(TENANT, alice.userId);
    await decideDeductionType(TENANT, bob.userId, type, "published");
    await asActor(
      TENANT,
      bob.userId,
      async (tx) =>
        await tx`
        INSERT INTO awcms_hr_payroll_recovery_approvals
          (tenant_id, recovery_line_id, agreement_clause)
        VALUES (${TENANT}, ${claim}, 'Company rules, clause 12 (invented)')`
    );
    const run = await runOf("900", "draft", {
      period: february,
      lines: [
        {
          kind: "deduction",
          amount: "50",
          deductionTypeId: type,
          evidenceRef: "doc:invented-961"
        }
      ]
    });
    await asActor(
      TENANT,
      alice.userId,
      async (tx) =>
        await tx`
        INSERT INTO awcms_hr_payroll_run_lines
          (tenant_id, run_id, employment_id, element_kind, element_code, amount,
           basis, recovers_line_id)
        VALUES (${TENANT}, ${run}, ${employee}, 'recovery', 'overpayment', -100,
                'netting', ${claim})`
    );
    await advance(run, "paid");

    const slip = (await slips()).find((row) => row.run_id === run)!;

    expect(slip).toMatchObject({
      gross: "900.0000",
      deductions: "50.0000",
      recoveries: "-100.0000",
      net: "750.0000",
      released: true
    });

    const detail = await asActor(TENANT, erin.userId, (tx) =>
      getOwnPayslip(tx, TENANT, erin.userId, slip.id)
    );

    expect(
      detail!.lines
        .map((line) => [line.elementKind, line.amount, line.claimOpenNow])
        .sort()
    ).toEqual([
      ["deduction", "50.0000", null],
      ["earning", "900.0000", null],
      ["recovery", "-100.0000", "900.0000"]
    ]);
  });

  test("release needs the payment, and only the employee paid acknowledges", async () => {
    const run = await runOf("1000", "finalized");

    await assertRejected(
      stamp(bob.userId, "released_at"),
      /released once, by recording the payment/
    );
    await move(TENANT, carol.userId, run, PAY);
    await assertRejected(
      stamp(bob.userId, "acknowledged_at"),
      /only the employee it pays/
    );
    expect(await slips()).toMatchObject([
      { released: true, acknowledged: false }
    ]);

    // The control: the same statement by the employee is accepted.
    await stamp(erin.userId, "acknowledged_at");
    expect(await slips()).toMatchObject([{ acknowledged: true }]);
  });

  test("a note needs a released payslip", async () => {
    const run = await runOf("1000", "finalized");
    const [slip] = await slips();
    const note = () =>
      asActor(
        TENANT,
        bob.userId,
        async (tx) =>
          await tx`
          INSERT INTO awcms_hr_payslip_notes
            (tenant_id, payslip_id, correction_note)
          VALUES (${TENANT}, ${slip!.id}, 'Invented correction')`
      );

    await assertRejected(note(), /added to a released payslip/);
    await move(TENANT, carol.userId, run, PAY);
    await note();
  });

  test("no payslip is inserted for a run that is not finalized, or for a reversal", async () => {
    const draft = await runOf("1000", "draft");
    const insert = (runId: string) =>
      asActor(
        TENANT,
        alice.userId,
        async (tx) =>
          await tx`
          INSERT INTO awcms_hr_payslips (tenant_id, run_id, employment_id)
          VALUES (${TENANT}, ${runId}, ${employee})`
      );

    await assertRejected(insert(draft), /finalized or paid run/);
    await advance(draft, "paid");
    await assertRejected(
      insert(await reverse(draft, "-1000")),
      /not a reversal/
    );
    expect(await slips()).toHaveLength(1);
  });

  test("another tenant sees neither a payslip nor a note, and stamps none", async () => {
    await runOf("1000", "paid");
    const [slip] = await slips();
    await asActor(
      TENANT,
      bob.userId,
      async (tx) =>
        await tx`
        INSERT INTO awcms_hr_payslip_notes
          (tenant_id, payslip_id, correction_note)
        VALUES (${TENANT}, ${slip!.id}, 'Invented correction')`
    );
    const stranger = await seedLogin(OTHER_TENANT);
    const seen = (tenantId: string, actor: string) =>
      asActor(tenantId, actor, async (tx) => {
        const [row] = (await tx`
          SELECT (SELECT count(*)::int FROM awcms_hr_payslips) AS slips,
                 (SELECT count(*)::int FROM awcms_hr_payslip_notes) AS notes
        `) as { slips: number; notes: number }[];

        return row;
      });

    // The control: the owner of the rows sees both.
    expect(await seen(TENANT, bob.userId)).toEqual({ slips: 1, notes: 1 });
    expect(await seen(OTHER_TENANT, stranger.userId)).toEqual({
      slips: 0,
      notes: 0
    });
    const stamped = await asActor(
      OTHER_TENANT,
      stranger.userId,
      async (tx) =>
        (await tx`
          UPDATE awcms_hr_payslips SET acknowledged_at = now()
          RETURNING id`) as unknown[]
    );

    expect(stamped).toEqual([]);
    expect(await slips()).toMatchObject([{ acknowledged: false }]);
  });
});
