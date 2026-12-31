/**
 * The reversal of a payroll run and the recovery of an overpayment, against a real
 * PostgreSQL as the least-privilege runtime role (Issue #957, ADR-0136 Amendment A1;
 * docs/awcms/hr-payroll.md section 7.4).
 *
 * A route asks for a reversal and finalizes it (Issue #960). None writes its lines,
 * calculates it or sets a claim off yet, so the tests write the SQL a handler would. They prove SOD25 to SOD27 and the one thing that matters to the employee:
 * the same money is paid once, and at most half of a payment is taken back.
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
  getOwnerSql,
  getWorkerRoleSql,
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
  cancel,
  createPeriod,
  createRun,
  decideDeductionType,
  draftDeductionType,
  finalize,
  forbidRunWrites,
  lockPeriod,
  move,
  PAY,
  removeLines,
  seedEmployment,
  seedLogin,
  seedProfile,
  setMode,
  type Line,
  type Login
} from "./hr-payroll-run-fixtures";

const TENANT = "a9570000-0000-4000-8000-00000000003a";
const OTHER_TENANT = "a9570000-0000-4000-8000-00000000003b";
const APPROVALS = "awcms_hr_payroll_recovery_approvals";
const CLAUSE = "Company rules, clause 12 (invented)";

type Row = Record<string, unknown>;

async function firstId(rows: Promise<unknown>): Promise<string> {
  return ((await rows) as { id: string }[])[0]!.id;
}

async function readRun(id: string): Promise<Row> {
  return (
    (await getAdminSql()`
      SELECT status, kind, reverses_run_id, corrects_run_id, reverses_paid_by,
             reversed_by, created_by, finalized_by, paid_by, gross_total::text AS gross,
             recovery_total::text AS recovery, claim_total::text AS claims,
             net_total::text AS net
      FROM awcms_hr_payroll_runs WHERE id = ${id}`) as Row[]
  )[0]!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll reversal and recovery (Issue #957, Amendment A1)", () => {
  // Alice prepares, Bob approves, Carol pays, Dave asks for reversals.
  let alice: Login;
  let bob: Login;
  let carol: Login;
  let dave: Login;
  let january: string;
  let february: string;
  let employee: string;

  /** What the migrations grant, before the tests add the rights of later slices. */
  let shipped: Row[] = [];

  beforeAll(async () => {
    await setupIntegrationDatabase();
    shipped = (await getAdminSql()`
      SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS may
      FROM information_schema.role_table_grants
      WHERE table_name = ${APPROVALS}
        AND grantee IN ('awcms_app', 'awcms_worker', 'PUBLIC')
      GROUP BY grantee`) as Row[];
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
      VALUES (${TENANT}, 'rev-a', 'Rev A'), (${OTHER_TENANT}, 'rev-b', 'Rev B')
    `;
    alice = await seedLogin(TENANT);
    bob = await seedLogin(TENANT);
    carol = await seedLogin(TENANT);
    dave = await seedLogin(TENANT);
    january = await createPeriod(TENANT, alice.userId, "2099-01");
    february = await createPeriod(TENANT, alice.userId, "2099-02");
    employee = await seedEmployment(TENANT);
  });

  type Reached = "draft" | "calculated" | "approved" | "finalized" | "paid";

  async function advance(run: string, to: Reached): Promise<string> {
    const steps: [Reached, string, string][] = [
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

  /** A run of one or more earning lines for `employee`, prepared by Alice. */
  async function runOf(
    amounts: string[],
    to: Reached,
    options: { period?: string; kind?: string; lines?: Line[] } = {}
  ): Promise<string> {
    const run = await createRun(
      TENANT,
      alice.userId,
      options.period ?? january,
      { kind: options.kind ?? "regular" }
    );

    for (const amount of amounts) {
      await addLine(TENANT, alice.userId, run, employee, { amount });
    }

    for (const line of options.lines ?? []) {
      await addLine(TENANT, alice.userId, run, employee, line);
    }

    return await advance(run, to);
  }

  function askReversal(
    actor: string,
    original: string,
    values: { period?: string; currency?: string } = {}
  ): Promise<string> {
    return asActor(TENANT, actor, (tx) =>
      firstId(tx`
        INSERT INTO awcms_hr_payroll_runs
          (tenant_id, period_id, kind, currency_code, reverses_run_id)
        VALUES (${TENANT}, ${values.period ?? january}, 'reversal',
                ${values.currency ?? "XTS"}, ${original})
        RETURNING id`)
    );
  }

  /** What a handler would write: every line negated, then the claims. */
  function writeReversal(
    actor: string,
    reversal: string,
    original: string,
    claims: Record<string, string> = {}
  ): Promise<void> {
    return asActor(TENANT, actor, async (tx) => {
      await tx`
        INSERT INTO awcms_hr_payroll_run_lines
          (tenant_id, run_id, employment_id, element_kind, element_code, amount,
           basis, worked_minutes, units, deduction_type_id, evidence_ref,
           compensation_id, rule_version_id, reverses_line_id)
        SELECT tenant_id, ${reversal}::uuid, employment_id, element_kind,
               element_code, -amount, basis, worked_minutes, units,
               deduction_type_id, evidence_ref, compensation_id,
               rule_version_id, id
        FROM awcms_hr_payroll_run_lines
        WHERE tenant_id = ${TENANT} AND run_id = ${original}
          AND removed_at IS NULL`;

      for (const [employmentId, amount] of Object.entries(claims)) {
        await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, element_kind, element_code, amount,
             basis)
          VALUES (${TENANT}, ${reversal}, ${employmentId}, 'recovery',
                  'overpayment', ${amount}::numeric, 'original_net')`;
      }
    });
  }

  async function claimOf(
    reversal: string,
    who: string = employee
  ): Promise<string> {
    return firstId(getAdminSql()`
      SELECT id FROM awcms_hr_payroll_run_lines
      WHERE run_id = ${reversal} AND employment_id = ${who}
        AND element_kind = 'recovery' AND reverses_line_id IS NULL
        AND removed_at IS NULL`);
  }

  /** A paid run, reversed. Returns the original, its reversal and the claim. */
  async function reversedRun(
    amount: string,
    options: { kind?: string } = {}
  ): Promise<{ original: string; reversal: string; claim: string }> {
    const original = await runOf([amount], "paid", options);
    const reversal = await askReversal(dave.userId, original);
    await writeReversal(alice.userId, reversal, original, {
      [employee]: `-${amount}`
    });
    await advance(reversal, "finalized");

    return { original, reversal, claim: await claimOf(reversal) };
  }

  function replacement(
    original: string,
    options: { period?: string; kind?: string; actor?: string } = {}
  ): Promise<string> {
    return asActor(TENANT, options.actor ?? alice.userId, (tx) =>
      firstId(tx`
        INSERT INTO awcms_hr_payroll_runs
          (tenant_id, period_id, kind, currency_code, corrects_run_id)
        VALUES (${TENANT}, ${options.period ?? january},
                ${options.kind ?? "regular"}, 'XTS', ${original})
        RETURNING id`)
    );
  }

  function net(
    run: string,
    claim: string,
    amount: string,
    actor: string = alice.userId,
    who: string = employee
  ): Promise<string> {
    return asActor(TENANT, actor, (tx) =>
      firstId(tx`
        INSERT INTO awcms_hr_payroll_run_lines
          (tenant_id, run_id, employment_id, element_kind, element_code, amount,
           basis, recovers_line_id)
        VALUES (${TENANT}, ${run}, ${who}, 'recovery', 'overpayment',
                ${amount}::numeric, 'netting', ${claim})
        RETURNING id`)
    );
  }

  function approveNetting(
    actor: string,
    claim: string,
    clause: string = CLAUSE
  ): Promise<string> {
    return asActor(TENANT, actor, (tx) =>
      firstId(tx`
        INSERT INTO awcms_hr_payroll_recovery_approvals
          (tenant_id, recovery_line_id, agreement_clause)
        VALUES (${TENANT}, ${claim}, ${clause})
        RETURNING id`)
    );
  }

  async function remaining(line: string): Promise<string> {
    const rows = (await getAdminSql()`
      SELECT recovery_remaining::text AS rest FROM awcms_hr_payroll_run_lines
      WHERE id = ${line}`) as { rest: string }[];

    return rows[0]!.rest;
  }

  describe("a reversal is a run with its own chain", () => {
    test("it undoes the original to the last digit, and takes effect when it is finalized", async () => {
      const original = await runOf(["1000.1234", "0.0001"], "paid");
      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000.1235"
      });
      await advance(reversal, "approved");

      expect((await readRun(original)).status).toBe("paid");

      await move(TENANT, bob.userId, reversal, finalize(1));

      expect(await readRun(reversal)).toMatchObject({
        status: "finalized",
        kind: "reversal",
        reverses_run_id: original,
        corrects_run_id: original,
        reverses_paid_by: carol.userId,
        gross: "-1000.1235",
        recovery: "0.0000",
        claims: "-1000.1235",
        net: "-1000.1235"
      });
      expect(await readRun(original)).toMatchObject({
        status: "reversed",
        reversed_by: dave.userId,
        paid_by: carol.userId,
        net: "1000.1235"
      });
      const events = (await getAdminSql()`
        SELECT from_status, to_status, actor_tenant_user_id AS actor
        FROM awcms_hr_payroll_run_events WHERE run_id = ${original}
        ORDER BY seq DESC LIMIT 1`) as Row[];
      expect(events).toEqual([
        { from_status: "paid", to_status: "reversed", actor: bob.userId }
      ]);
    });

    test("SOD25: whoever paid the original neither asks for the reversal nor approves it, also with another login", async () => {
      const original = await runOf(["1000"], "paid");
      const carolAgain = await seedLogin(TENANT, carol.profileId);

      for (const actor of [carol, carolAgain]) {
        await assertRejected(
          askReversal(actor.userId, original),
          /paid a run cannot ask for its reversal/
        );
      }

      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await move(TENANT, alice.userId, reversal, CALCULATE);

      for (const actor of [carol, carolAgain]) {
        await assertRejected(
          move(TENANT, actor.userId, reversal, approve(1)),
          /paid a run cannot approve its reversal/
        );
      }
    });

    for (const mode of ["strict", "relaxed"] as const) {
      test(`SOD26, ${mode}: whoever asks for the reversal writes no line of it, does not calculate and does not approve`, async () => {
        await setMode(TENANT, carol.userId, mode);
        const original = await runOf(["1000"], "paid");
        const reversal = await askReversal(dave.userId, original);
        const daveAgain = await seedLogin(TENANT, dave.profileId);

        await assertRejected(
          writeReversal(dave.userId, reversal, original),
          /asked for a reversal cannot write/
        );
        await writeReversal(alice.userId, reversal, original, {
          [employee]: "-1000"
        });

        for (const actor of [dave, daveAgain]) {
          await assertRejected(
            move(TENANT, actor.userId, reversal, CALCULATE),
            /asked for a reversal cannot calculate or approve/
          );
        }

        await move(TENANT, alice.userId, reversal, CALCULATE);

        for (const actor of [dave, daveAgain]) {
          await assertRejected(
            move(TENANT, actor.userId, reversal, approve(1)),
            /asked for a reversal cannot calculate or approve/
          );
        }
      });
    }

    for (const mode of ["strict", "relaxed"] as const) {
      test(`${mode}: whoever asks for the reversal may finalize it (owner decision, 28 December 2026)`, async () => {
        await setMode(TENANT, carol.userId, mode);
        const original = await runOf(["1000"], "paid");
        const reversal = await askReversal(dave.userId, original);
        await writeReversal(alice.userId, reversal, original, {
          [employee]: "-1000"
        });
        await advance(reversal, "approved");
        await move(TENANT, dave.userId, reversal, finalize(1));

        expect(await readRun(reversal)).toMatchObject({
          status: "finalized",
          created_by: dave.userId,
          finalized_by: dave.userId
        });
        expect(await readRun(original)).toMatchObject({
          status: "reversed",
          reversed_by: dave.userId
        });
      });
    }

    test("a reversal finalized while its trigger is disabled leaves the original paid, and one step by hand repairs it", async () => {
      const original = await runOf(["1000"], "paid");
      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await advance(reversal, "approved");

      const admin = getAdminSql();
      await admin`ALTER TABLE awcms_hr_payroll_runs
        DISABLE TRIGGER awcms_hr_payroll_runs_reverse`;
      try {
        await move(TENANT, bob.userId, reversal, finalize(1));
      } finally {
        await admin`ALTER TABLE awcms_hr_payroll_runs
          ENABLE TRIGGER awcms_hr_payroll_runs_reverse`;
      }

      expect((await readRun(original)).status).toBe("paid");
      await approveNetting(bob.userId, await claimOf(reversal));

      await move(TENANT, bob.userId, original, "status = 'reversed'");

      expect(await readRun(original)).toMatchObject({
        status: "reversed",
        reversed_by: dave.userId
      });
      await replacement(original);
    });

    test("the pairs hold by constraint when the triggers are off", async () => {
      const original = await runOf(["1000"], "paid");
      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await advance(reversal, "approved");

      for (const [run, change] of [
        [reversal, `calculated_by = '${dave.userId}'`],
        [reversal, `approved_by = '${dave.userId}'`],
        [reversal, `approved_by = '${carol.userId}'`],
        [reversal, `created_by = '${carol.userId}'`],
        [reversal, "status = 'paid'"],
        [reversal, "corrects_run_id = NULL"],
        [
          original,
          `status = 'reversed', reversed_at = now(), reversed_by = '${carol.userId}'`
        ]
      ] as const) {
        await assertRejected(
          getAdminSql().begin(async (tx) => {
            await tx`SET LOCAL session_replication_role = replica`;
            await tx.unsafe(
              `UPDATE awcms_hr_payroll_runs SET ${change} WHERE id = '${run}'`
            );
          }),
          /check constraint/
        );
      }
    });

    test("nobody takes a step of a reversal of their own pay", async () => {
      const erin = await seedLogin(TENANT);
      const hers = await seedEmployment(TENANT, {
        profileId: erin.profileId,
        userId: erin.userId
      });
      const original = await createRun(TENANT, alice.userId, january);
      await addLine(TENANT, alice.userId, original, hers);
      await advance(original, "paid");

      await assertRejected(
        askReversal(erin.userId, original),
        /pays the person who acts/
      );

      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [hers]: "-1000"
      });
      await assertRejected(
        move(TENANT, erin.userId, reversal, CALCULATE),
        /pays the person who acts/
      );
      await move(TENANT, alice.userId, reversal, CALCULATE);
      await assertRejected(
        move(TENANT, erin.userId, reversal, approve(1)),
        /pays the person who acts/
      );
      await advanceFrom(reversal);
      await assertRejected(
        approveNetting(erin.userId, await claimOf(reversal, hers)),
        /claim is on the person who acts/
      );
    });

    async function advanceFrom(run: string): Promise<void> {
      await move(TENANT, bob.userId, run, approve(1));
      await move(TENANT, bob.userId, run, finalize(1));
    }

    test("it negates every line and claims exactly what was paid", async () => {
      const original = await runOf(["1000", "50"], "paid");
      const reversal = await askReversal(dave.userId, original);
      const lines = (await getAdminSql()`
        SELECT l.id, l.amount::text AS amount FROM awcms_hr_payroll_run_lines l
        WHERE l.run_id = ${original} ORDER BY l.amount DESC`) as {
        id: string;
        amount: string;
      }[];
      const negate = (id: string, amount: string, kind = "earning") =>
        asActor(TENANT, alice.userId, (tx) =>
          firstId(tx`
            INSERT INTO awcms_hr_payroll_run_lines
              (tenant_id, run_id, employment_id, element_kind, element_code,
               amount, basis, reverses_line_id)
            VALUES (${TENANT}, ${reversal}, ${employee}, ${kind}, 'base_pay',
                    ${amount}::numeric, 'fixed', ${id})
            RETURNING id`)
        );

      await assertRejected(
        negate(lines[0]!.id, "-999.9999"),
        /not the negation of a line/
      );
      await assertRejected(
        negate(lines[0]!.id, "-1000", "withholding"),
        /not the negation of a line/
      );
      await negate(lines[0]!.id, "-1000");
      await assertRejected(
        negate(lines[0]!.id, "-1000"),
        /one_negation_key|duplicate key/
      );
      await assertRejected(
        addLine(TENANT, alice.userId, reversal, employee, { amount: "5" }),
        /negations and claims only/
      );
      await assertRejected(
        move(TENANT, alice.userId, reversal, CALCULATE),
        /negates every line/
      );
      await negate(lines[1]!.id, "-50");
      await assertRejected(
        move(TENANT, alice.userId, reversal, CALCULATE),
        /claims are not what the original paid/
      );
      await writeReversal(alice.userId, reversal, crypto.randomUUID(), {
        [employee]: "-1049.9999"
      });
      await assertRejected(
        move(TENANT, alice.userId, reversal, CALCULATE),
        /claims are not what the original paid/
      );
    });

    test("a line that was removed, from the original or from the reversal, counts nowhere", async () => {
      const original = await createRun(TENANT, alice.userId, january);
      await addLine(TENANT, alice.userId, original, employee);
      const mistake = await addLine(TENANT, alice.userId, original, employee, {
        amount: "77"
      });
      await removeLines(TENANT, alice.userId, `id = '${mistake}'`);
      await advance(original, "paid");
      const reversal = await askReversal(dave.userId, original);

      await assertRejected(
        asActor(
          TENANT,
          alice.userId,
          async (tx) =>
            await tx`
              INSERT INTO awcms_hr_payroll_run_lines
                (tenant_id, run_id, employment_id, element_kind, element_code,
                 amount, basis, reverses_line_id)
              VALUES (${TENANT}, ${reversal}, ${employee}, 'earning', 'base_pay',
                      -77, 'fixed', ${mistake})`
        ),
        /not the negation of a line of the original/
      );

      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await move(TENANT, alice.userId, reversal, CALCULATE);
      await assertRejected(
        removeLines(TENANT, dave.userId, `run_id = '${reversal}'`),
        /asked for a reversal cannot write its lines/
      );
      await removeLines(
        TENANT,
        alice.userId,
        `run_id = '${reversal}' AND reverses_line_id IS NOT NULL`
      );
      await assertRejected(
        move(TENANT, alice.userId, reversal, CALCULATE),
        /negates every line/
      );
      await removeLines(TENANT, alice.userId, `run_id = '${reversal}'`);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await move(TENANT, alice.userId, reversal, CALCULATE);
      await move(TENANT, bob.userId, reversal, approve(2));
      await move(TENANT, bob.userId, reversal, finalize(2));

      expect(await readRun(reversal)).toMatchObject({
        claims: "-1000.0000",
        net: "-1000.0000"
      });
      expect((await readRun(original)).status).toBe("reversed");
    });

    test("a removed claim cannot be netted or approved", async () => {
      const original = await runOf(["1000"], "paid");
      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      const removed = await claimOf(reversal);
      await removeLines(TENANT, alice.userId, `run_id = '${reversal}'`);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await advance(reversal, "finalized");

      await assertRejected(
        approveNetting(bob.userId, removed),
        /not a claim of a finalized reversal/
      );
      const right = await replacement(original);
      await assertRejected(
        net(right, removed, "-1000"),
        /not a claim on the employee/
      );
    });

    test("the database refuses a cancel of a reversal by the payee or the original payer, and a payment by who canceled one (sql/1400)", async () => {
      const erin = await seedLogin(TENANT);
      const hers = await seedEmployment(TENANT, { profileId: erin.profileId });
      const original = await runOf(["1000"], "paid");
      const paysErin = await createRun(TENANT, alice.userId, february, {
        kind: "off_cycle"
      });
      await addLine(TENANT, alice.userId, paysErin, hers, { amount: "10" });
      await advance(paysErin, "paid");

      // Carol paid both originals; Erin is paid by the second one.
      const ofCarols = await askReversal(dave.userId, original);
      const ofErins = await askReversal(dave.userId, paysErin, {
        period: february
      });

      await assertRejected(
        move(TENANT, carol.userId, ofCarols, cancel()),
        /the person who paid the original run does not cancel/
      );
      await assertRejected(
        move(TENANT, erin.userId, ofErins, cancel()),
        /a person the original run pays does not cancel/
      );
      await move(TENANT, dave.userId, ofCarols, cancel());

      const unpaid = await runOf(["10"], "finalized", {
        period: february,
        kind: "off_cycle"
      });
      const ofUnpaid = await askReversal(dave.userId, unpaid, {
        period: february
      });
      await move(TENANT, dave.userId, ofUnpaid, cancel());
      await assertRejected(
        move(TENANT, dave.userId, unpaid, PAY),
        /canceled a reversal of this run/
      );
      await move(TENANT, carol.userId, unpaid, PAY);
    });

    test("a run is reversed once; a reversal and an unfinished run never; a cancelled reversal leaves the way free", async () => {
      const draft = await runOf(["10"], "approved", { kind: "off_cycle" });
      await assertRejected(
        askReversal(dave.userId, draft),
        /only a finalized or paid run/
      );

      const original = await runOf(["1000"], "paid");
      const first = await askReversal(dave.userId, original);
      await assertRejected(
        askReversal(dave.userId, original),
        /one_reversal_key|duplicate key/
      );
      await move(TENANT, dave.userId, first, cancel());
      const second = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, second, original, {
        [employee]: "-1000"
      });
      await advance(second, "finalized");

      for (const run of [original, second]) {
        await assertRejected(
          askReversal(dave.userId, run),
          /only a finalized or paid run/
        );
      }
      await assertRejected(
        move(TENANT, carol.userId, second, PAY),
        /not a permitted transition/
      );
      await assertRejected(
        move(TENANT, dave.userId, original, "status = 'reversed'"),
        /not a permitted transition/
      );
    });

    test("no caller sets `reversed`, the chain or the payer", async () => {
      const original = await runOf(["1000"], "paid");
      await assertRejected(
        move(TENANT, dave.userId, original, "status = 'reversed'"),
        /by a finalized reversal only/
      );

      for (const [column, value] of [
        ["corrects_run_id", original],
        ["reverses_paid_by", dave.userId],
        ["claim_total", "0"]
      ] as const) {
        await assertRejected(
          asActor(TENANT, dave.userId, async (tx) => {
            await tx.unsafe(
              `INSERT INTO awcms_hr_payroll_runs
                 (tenant_id, period_id, kind, currency_code, reverses_run_id, ${column})
               VALUES ('${TENANT}', '${january}', 'reversal', 'XTS', '${original}', '${value}')`
            );
          }),
          /written by the database only/
        );
      }
    });

    test("a run that was finalized but never paid leaves no claim, and cannot be paid while it is being reversed", async () => {
      const original = await runOf(["1000"], "finalized");
      const reversal = await askReversal(dave.userId, original);

      await assertRejected(
        move(TENANT, carol.userId, original, PAY),
        /a reversal of this run is open/
      );
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await assertRejected(
        move(TENANT, alice.userId, reversal, CALCULATE),
        /claims are not what the original paid/
      );
      await removeLines(
        TENANT,
        alice.userId,
        `run_id = '${reversal}' AND element_kind = 'recovery'`
      );
      await advance(reversal, "finalized");
      expect(await readRun(original)).toMatchObject({
        status: "reversed",
        paid_by: null
      });

      // The next regular run is the only payment, so it needs no link.
      const next = await runOf(["800"], "paid");
      expect((await readRun(next)).net).toBe("800.0000");
      await assertRejected(replacement(original), /paid and reversed/);
    });

    test("a cancelled reversal lets the original be paid after all", async () => {
      const original = await runOf(["1000"], "finalized");
      const reversal = await askReversal(dave.userId, original);
      await move(TENANT, dave.userId, reversal, cancel());
      await move(TENANT, carol.userId, original, PAY);
      expect((await readRun(original)).status).toBe("paid");
    });

    test("a payment and a request for a reversal at the same time: one waits for the other", async () => {
      const original = await runOf(["1000"], "finalized");
      const outcome = await Promise.allSettled([
        move(TENANT, carol.userId, original, PAY),
        askReversal(dave.userId, original)
      ]);
      const run = await readRun(original);

      if (run.status === "paid") {
        // The payment came first, so the reversal knows who paid.
        const reversal = (outcome[1] as PromiseFulfilledResult<string>).value;
        expect((await readRun(reversal)).reverses_paid_by).toBe(carol.userId);
      } else {
        expect(outcome.map((entry) => entry.status)).toEqual([
          "rejected",
          "fulfilled"
        ]);
      }
    });

    test("it sits in an open period that is not before the original, in the same currency", async () => {
      const original = await runOf(["1000"], "paid", { period: february });

      await assertRejected(
        askReversal(dave.userId, original),
        /not dated before it/
      );
      await assertRejected(
        askReversal(dave.userId, original, {
          period: february,
          currency: "XXX"
        }),
        /currency of the original/
      );
      await lockPeriod(TENANT, alice.userId, february);
      await assertRejected(
        askReversal(dave.userId, original, { period: february }),
        /the period is locked/
      );
      const march = await createPeriod(TENANT, alice.userId, "2099-03");
      await askReversal(dave.userId, original, { period: march });
    });

    test("it still works after the employment was closed or a deduction type withdrawn", async () => {
      const type = await draftDeductionType(TENANT, alice.userId);
      await decideDeductionType(TENANT, bob.userId, type, "published");
      const original = await runOf(["1000"], "paid", {
        lines: [
          {
            kind: "deduction",
            amount: "100",
            deductionTypeId: type,
            evidenceRef: "doc:invented-2"
          },
          { kind: "withholding", amount: "50" },
          { kind: "employer_contribution", amount: "70" }
        ]
      });
      await decideDeductionType(TENANT, bob.userId, type, "retired");
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE awcms_hr_employments SET deleted_at = now()
                 WHERE id = ${employee}`;
      });
      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-850"
      });
      await advance(reversal, "finalized");
      expect(await readRun(reversal)).toMatchObject({
        net: "-850.0000",
        claims: "-850.0000"
      });
    });
  });

  describe("SOD27: the replacement pays the difference only", () => {
    test("the correct pay is higher: only the rest is paid, and nothing stays open", async () => {
      const { original, claim } = await reversedRun("1000");
      const run = await replacement(original);
      await addLine(TENANT, alice.userId, run, employee, { amount: "1200" });

      await assertRejected(
        move(TENANT, alice.userId, run, CALCULATE),
        /money the employee already has/
      );
      const line = await net(run, claim, "-1000");
      await advance(run, "paid");

      expect(await remaining(line)).toBe("0.0000");
      expect(await readRun(run)).toMatchObject({
        gross: "1200.0000",
        recovery: "-1000.0000",
        net: "200.0000"
      });
    });

    test("the correct pay is lower: nothing is paid now, and the rest stays on the claim", async () => {
      const { original, claim } = await reversedRun("1000");
      const run = await replacement(original);
      await addLine(TENANT, alice.userId, run, employee, { amount: "800" });
      const line = await net(run, claim, "-800");
      await advance(run, "paid");

      expect(await remaining(line)).toBe("200.0000");
      expect((await readRun(run)).net).toBe("0.0000");
    });

    test("a plain regular run cannot pay the period again", async () => {
      await reversedRun("1000");
      const run = await runOf(["1200"], "draft");
      await assertRejected(
        move(TENANT, alice.userId, run, CALCULATE),
        /must be its replacement/
      );
    });

    test("a replacement names the first run, has the right kind, and there is one at a time", async () => {
      const paid = await runOf(["10"], "paid", { kind: "off_cycle" });
      await assertRejected(replacement(paid), /paid and reversed/);

      const { original, reversal } = await reversedRun("1000");
      await assertRejected(replacement(reversal), /paid and reversed/);
      await assertRejected(
        replacement(original, { kind: "off_cycle" }),
        /kind of the original/
      );
      await assertRejected(
        replacement(original, { period: february }),
        /off_cycle in a later period/
      );
      const first = await replacement(original, {
        period: february,
        kind: "off_cycle"
      });
      await assertRejected(
        replacement(original),
        /one_replacement_key|duplicate key/
      );
      await move(TENANT, alice.userId, first, cancel());
      await replacement(original);
    });

    test("a reversed replacement gives its part back, and the next one sets off both claims", async () => {
      const { original, claim } = await reversedRun("1000");
      const wrong = await replacement(original);
      await addLine(TENANT, alice.userId, wrong, employee, { amount: "1200" });
      await net(wrong, claim, "-1000");
      await advance(wrong, "paid");

      const second = await askReversal(dave.userId, wrong);
      await writeReversal(alice.userId, second, wrong, { [employee]: "-200" });
      await advance(second, "finalized");
      expect(await readRun(second)).toMatchObject({
        corrects_run_id: original,
        gross: "-1200.0000",
        recovery: "1000.0000",
        net: "-200.0000",
        claims: "-200.0000"
      });

      // Correct is 1100: the employee holds 1000 and 200.
      const right = await replacement(original);
      await addLine(TENANT, alice.userId, right, employee, { amount: "1100" });
      await net(right, claim, "-1000");
      await assertRejected(
        move(TENANT, alice.userId, right, CALCULATE),
        /money the employee already has/
      );
      const line = await net(right, await claimOf(second), "-100");
      await advance(right, "paid");
      expect(await remaining(line)).toBe("100.0000");
      expect((await readRun(right)).net).toBe("0.0000");
    });

    test("it sets off the claims of its own chain only", async () => {
      const { original } = await reversedRun("1000");
      const { claim: foreign } = await reversedRun("70", {
        kind: "off_cycle"
      });
      const run = await replacement(original);
      await addLine(TENANT, alice.userId, run, employee, { amount: "1200" });
      await assertRejected(net(run, foreign, "-70"), /own chain only/);
    });
  });

  describe("netting against later pay", () => {
    test("needs an approval of its own, by a person who neither prepared nor asked for the reversal nor writes the line", async () => {
      const { claim } = await reversedRun("1000");
      const run = await runOf(["900"], "draft", { period: february });

      await assertRejected(net(run, claim, "-100"), /is not approved/);

      for (const actor of [alice, dave]) {
        await assertRejected(
          approveNetting(actor.userId, claim),
          /asked for the reversal or prepared it/
        );
      }
      for (const clause of ["", "ab", " padded", "two\nlines"]) {
        await assertRejected(
          approveNetting(bob.userId, claim, clause),
          /clause_check/
        );
      }

      await approveNetting(bob.userId, claim);
      await assertRejected(
        approveNetting(bob.userId, claim),
        /duplicate key|line_key/
      );
      await assertRejected(
        net(run, claim, "-100", bob.userId),
        /by the person who writes this line/
      );
      await net(run, claim, "-100");
      await advance(run, "paid");
      expect(await readRun(run)).toMatchObject({
        recovery: "-100.0000",
        net: "800.0000"
      });
    });

    test("the employee does not approve it, whether the link to their login is new or was removed", async () => {
      const relink = (
        employment: string,
        profile: string,
        user: string | null
      ) =>
        getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            UPDATE awcms_hr_employments
            SET profile_id = ${profile}, tenant_user_id = ${user},
                last_tenant_user_id = NULL
            WHERE id = ${employment}`;
        });
      const claimOn = async (employment: string) => {
        const original = await createRun(TENANT, alice.userId, january, {
          kind: "off_cycle"
        });
        await addLine(TENANT, alice.userId, original, employment);
        await advance(original, "paid");
        const reversal = await askReversal(dave.userId, original);
        await writeReversal(alice.userId, reversal, original, {
          [employment]: "-1000"
        });
        await advance(reversal, "finalized");
        return await claimOf(reversal, employment);
      };
      const erin = await seedLogin(TENANT);

      // No login when the claim was written; it is linked later.
      const late = await seedEmployment(TENANT);
      const lateClaim = await claimOn(late);
      await relink(late, erin.profileId, erin.userId);

      // The claim recorded the login; the employment no longer shows it.
      const frank = await seedLogin(TENANT);
      const gone = await seedEmployment(TENANT, {
        profileId: frank.profileId,
        userId: frank.userId
      });
      const goneClaim = await claimOn(gone);
      await relink(gone, await seedProfile(TENANT), null);

      for (const [login, claim] of [
        [erin, lateClaim],
        [frank, goneClaim]
      ] as const) {
        await assertRejected(
          approveNetting(login.userId, claim),
          /claim is on the person who acts/
        );
        await approveNetting(bob.userId, claim);
      }
    });

    test("a claim that is not finalized, not a claim or not of this employee is refused", async () => {
      const original = await runOf(["1000"], "paid");
      const reversal = await askReversal(dave.userId, original);
      await writeReversal(alice.userId, reversal, original, {
        [employee]: "-1000"
      });
      await advance(reversal, "approved");
      const claim = await claimOf(reversal);
      await assertRejected(
        approveNetting(bob.userId, claim),
        /not a claim of a finalized reversal/
      );
      await move(TENANT, bob.userId, reversal, finalize(1));
      await approveNetting(bob.userId, claim);

      const colleague = await seedEmployment(TENANT);
      const run = await runOf(["900"], "draft", { period: february });
      await addLine(TENANT, alice.userId, run, colleague, { amount: "900" });
      await assertRejected(
        net(run, claim, "-10", alice.userId, colleague),
        /not a claim on the employee/
      );
      const earning = await firstId(getAdminSql()`
        SELECT id FROM awcms_hr_payroll_run_lines WHERE run_id = ${original}`);
      await assertRejected(
        net(run, earning, "-10"),
        /not a claim on the employee/
      );
      await assertRejected(
        addLine(TENANT, alice.userId, run, employee, {
          kind: "recovery",
          amount: "-10"
        }),
        /belong to a reversal/
      );
    });

    test("all deductions together take at most half of the payment, to the last digit; the rest is carried forward", async () => {
      const { claim } = await reversedRun("1000");
      await approveNetting(bob.userId, claim);
      const type = await draftDeductionType(TENANT, alice.userId);
      await decideDeductionType(TENANT, bob.userId, type, "published");
      // Payment 1000 - 100 = 900, so the limit is 450; the loan takes 150 of it.
      const lines: Line[] = [
        { kind: "withholding", amount: "100" },
        {
          kind: "deduction",
          amount: "150",
          deductionTypeId: type,
          evidenceRef: "doc:invented-3"
        }
      ];
      const run = await runOf(["1000"], "draft", { period: february, lines });
      const tooMuch = await net(run, claim, "-300.0001");

      await assertRejected(
        move(TENANT, alice.userId, run, CALCULATE),
        /more than half of the payment/
      );
      await removeLines(TENANT, alice.userId, `id = '${tooMuch}'`);
      const line = await net(run, claim, "-300");
      await advance(run, "paid");

      expect(await remaining(line)).toBe("700.0000");
      expect((await readRun(run)).net).toBe("450.0000");

      const march = await createPeriod(TENANT, alice.userId, "2099-03");
      const next = await runOf(["2000"], "draft", { period: march });
      await assertRejected(
        net(next, claim, "-700.0001"),
        /more than what is open/
      );
      const last = await net(next, claim, "-700");
      await advance(next, "paid");
      expect(await remaining(last)).toBe("0.0000");
    });

    test("the limit also holds without a recovery", async () => {
      const type = await draftDeductionType(TENANT, alice.userId);
      await decideDeductionType(TENANT, bob.userId, type, "published");
      const run = await runOf(["1000"], "draft", {
        lines: [
          {
            kind: "deduction",
            amount: "500.0001",
            deductionTypeId: type,
            evidenceRef: "doc:invented-4"
          }
        ]
      });
      await assertRejected(
        move(TENANT, alice.userId, run, CALCULATE),
        /more than half of the payment/
      );
    });

    test("two runs cannot take the same part of a claim, and a cancelled run gives it back", async () => {
      const { claim } = await reversedRun("1000");
      await approveNetting(bob.userId, claim);
      const one = await runOf(["2000"], "draft", { period: february });
      const two = await runOf(["2000"], "draft", {
        period: february,
        kind: "off_cycle"
      });

      const outcomes = await Promise.allSettled([
        net(one, claim, "-700"),
        net(two, claim, "-700")
      ]);
      expect(outcomes.map((entry) => entry.status).sort()).toEqual([
        "fulfilled",
        "rejected"
      ]);
      const [first, second] =
        outcomes[0]!.status === "fulfilled" ? [one, two] : [two, one];
      const rest = await net(second, claim, "-300");
      expect(await remaining(rest)).toBe("0.0000");

      await move(TENANT, alice.userId, second, CALCULATE);
      await move(TENANT, alice.userId, first, cancel());
      // Its line says that nothing is left, which is not true any more.
      await assertRejected(
        move(TENANT, bob.userId, second, approve(1)),
        /out of date/
      );
      await removeLines(TENANT, alice.userId, `id = '${rest}'`);
      expect(await remaining(await net(second, claim, "-300"))).toBe(
        "700.0000"
      );
      await move(TENANT, alice.userId, second, CALCULATE);
      await move(TENANT, bob.userId, second, approve(2));
    });

    test("what is left is never sent by a caller", async () => {
      const { claim } = await reversedRun("1000");
      await approveNetting(bob.userId, claim);
      const run = await runOf(["900"], "draft", { period: february });
      await assertRejected(
        asActor(TENANT, alice.userId, async (tx) => {
          await tx`
            INSERT INTO awcms_hr_payroll_run_lines
              (tenant_id, run_id, employment_id, element_kind, element_code,
               amount, basis, recovers_line_id, recovery_remaining)
            VALUES (${TENANT}, ${run}, ${employee}, 'recovery', 'overpayment',
                    -1, 'netting', ${claim}, 0)`;
        }),
        /written by the database only/
      );
    });
  });

  describe("the approvals table", () => {
    test("is isolated, append-only, and closed to the worker", async () => {
      const { claim } = await reversedRun("1000");
      const approval = await approveNetting(bob.userId, claim);
      const stranger = await seedLogin(OTHER_TENANT);
      const seen = await asActor(
        OTHER_TENANT,
        stranger.userId,
        async (tx) =>
          (await tx`SELECT 1 FROM awcms_hr_payroll_recovery_approvals`) as Row[]
      );
      expect(seen).toHaveLength(0);

      const rls = (await getAdminSql()`
        SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
        FROM pg_class WHERE relname = ${APPROVALS}`) as Row[];
      expect(rls).toEqual([{ enabled: true, forced: true }]);
      expect(shipped).toEqual([{ grantee: "awcms_app", may: "SELECT" }]);
      await assertRejected(
        getWorkerRoleSql().unsafe(`SELECT count(*) FROM ${APPROVALS}`),
        /permission denied/
      );

      for (const statement of [
        `UPDATE ${APPROVALS} SET agreement_clause = 'other' WHERE id = '${approval}'`,
        `DELETE FROM ${APPROVALS} WHERE id = '${approval}'`
      ]) {
        await assertRejected(
          getOwnerSql().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
            await tx.unsafe(statement);
          }),
          /never changed or deleted/
        );
      }
    });
  });
});
