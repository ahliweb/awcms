/**
 * Payroll runs, their lines, their event log and the deduction types against a
 * real PostgreSQL, as the least-privilege runtime role with FORCE RLS
 * (Issue #957, ADR-0132, ADR-0136; docs/awcms/hr-payroll.md section 7.5).
 *
 * No route calculates a run yet (Issue #960), so these tests write the SQL a handler
 * would. What they prove must hold whatever that handler does:
 *
 *   * who may calculate, approve, finalize and pay, in both modes (the database
 *     rows of the SoD matrix: SOD1 to SOD12, SOD21, SOD23, SOD28), with "the same
 *     person" also recognised behind a second login;
 *   * an approval counts for the figures that were read and for nothing else;
 *   * totals are exact and are computed by the database;
 *   * a run is frozen from its approval, for the owner of the tables as well.
 *
 * Every person, amount and citation is invented. Gated on `DATABASE_URL`.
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
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  ACTOR_SETTING,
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
  insertLine,
  lockPeriod,
  move,
  PAY,
  removeLines,
  removeLinesIn,
  seedEmployment,
  seedLogin,
  seedProfile,
  setMode,
  shareAPrincipal,
  type Line,
  type Login
} from "./hr-payroll-run-fixtures";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const TENANT_A = "a9570000-0000-4000-8000-00000000001a";
const TENANT_B = "a9570000-0000-4000-8000-00000000001b";

const DEDUCTION_TYPES = "awcms_hr_payroll_deduction_types";
const RUNS = "awcms_hr_payroll_runs";
const LINES = "awcms_hr_payroll_run_lines";
const EVENTS = "awcms_hr_payroll_run_events";
const TABLES = [DEDUCTION_TYPES, RUNS, LINES, EVENTS] as const;

const APP_MAY: Record<(typeof TABLES)[number], string> = {
  [DEDUCTION_TYPES]: "INSERT,SELECT,UPDATE",
  [RUNS]: "INSERT,SELECT,UPDATE",
  [LINES]: "INSERT,SELECT,UPDATE",
  [EVENTS]: "INSERT,SELECT"
};

async function readRun(id: string): Promise<Record<string, unknown>> {
  const rows = (await getAdminSql()`
    SELECT status, sod_mode, calculation_revision::int AS revision, totals_digest,
           line_count, employee_count, gross_total::text AS gross,
           deduction_total::text AS deductions, withholding_total::text AS withholding,
           employer_total::text AS employer, net_total::text AS net, run_no,
           created_by, calculated_by, approved_by, finalized_by, paid_by, cancelled_by
    FROM awcms_hr_payroll_runs WHERE id = ${id}
  `) as Record<string, unknown>[];

  return rows[0]!;
}

async function eventCount(runId: string): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_hr_payroll_run_events WHERE run_id = ${runId}
  `) as { n: number }[];

  return rows[0]!.n;
}

async function statusOf(id: string): Promise<unknown> {
  return (await readRun(id)).status;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll runs: database invariants (Issue #957)", () => {
  let alice: Login;
  let bob: Login;
  let carol: Login;
  let period: string;
  let employee: string;

  /** What the migrations grant, read before the tests add the rights of later slices. */
  let shipped: { table: string; grantee: string; may: string }[] = [];

  beforeAll(async () => {
    await setupIntegrationDatabase();
    shipped = (await getAdminSql()`
      SELECT table_name AS table, grantee,
             string_agg(DISTINCT privilege_type, ',' ORDER BY privilege_type) AS may
      FROM (
        SELECT table_name, grantee, privilege_type
        FROM information_schema.role_table_grants
        UNION ALL
        SELECT table_name, grantee, privilege_type
        FROM information_schema.column_privileges
      ) granted
      WHERE table_name IN (SELECT unnest(string_to_array(${TABLES.join(",")}, ',')))
        AND grantee IN ('awcms_app', 'awcms_worker', 'PUBLIC')
      GROUP BY table_name, grantee`) as typeof shipped;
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
      VALUES (${TENANT_A}, 'run-a', 'Run A'), (${TENANT_B}, 'run-b', 'Run B')
    `;
    alice = await seedLogin(TENANT_A);
    bob = await seedLogin(TENANT_A);
    carol = await seedLogin(TENANT_A);
    period = await createPeriod(TENANT_A, alice.userId, "2099-01");
    employee = await seedEmployment(TENANT_A);
  });

  /** A run of `period` with one line, written by `author`, moved up to `status`. */
  async function runAt(
    status: "draft" | "calculated" | "approved" | "finalized" | "paid",
    options: { author?: Login; employment?: string; line?: Line } = {}
  ): Promise<string> {
    const author = (options.author ?? alice).userId;
    const id = await createRun(TENANT_A, author, period, { kind: "off_cycle" });
    await addLine(
      TENANT_A,
      author,
      id,
      options.employment ?? employee,
      options.line
    );
    const steps: [string, string, string][] = [
      ["calculated", author, CALCULATE],
      ["approved", bob.userId, approve(1)],
      ["finalized", bob.userId, finalize(1)],
      ["paid", carol.userId, PAY]
    ];

    if (status === "draft") return id;

    for (const [reached, actor, change] of steps) {
      await move(TENANT_A, actor, id, change);
      if (reached === status) return id;
    }

    throw new Error(`unreachable: ${status}`);
  }

  async function publishedType(
    values: Parameters<typeof draftDeductionType>[2] = {}
  ): Promise<string> {
    const id = await draftDeductionType(TENANT_A, alice.userId, values);
    await decideDeductionType(TENANT_A, bob.userId, id, "published");

    return id;
  }

  describe("isolation and privileges", () => {
    test("RLS is ENABLED and FORCED on every table, with USING and WITH CHECK", async () => {
      for (const table of TABLES) {
        const rows = (await getAdminSql()`
          SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                 bool_and(p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL) AS both
          FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
          WHERE c.relname = ${table}
          GROUP BY 1, 2
        `) as Record<string, boolean>[];

        expect({ table, rows }).toEqual({
          table,
          rows: [{ enabled: true, forced: true, both: true }]
        });
      }
    });

    test("as shipped the runtime role edits no line and deletes nothing; the worker has nothing", async () => {
      for (const table of TABLES) {
        expect({
          table,
          rows: shipped.filter((row) => row.table === table)
        }).toEqual({
          table,
          rows: [{ table, grantee: "awcms_app", may: APP_MAY[table]! }]
        });
        await assertRejected(
          getWorkerRoleSql().unsafe(`SELECT count(*) FROM ${table}`),
          /permission denied/
        );
      }
    });

    test("another tenant sees nothing, moves nothing, and cannot point at our rows", async () => {
      const type = await publishedType();
      const run = await runAt("calculated");
      const other = await seedLogin(TENANT_B);

      for (const table of TABLES) {
        const rows = await asActor(
          TENANT_B,
          other.userId,
          async (tx) => (await tx.unsafe(`SELECT 1 FROM ${table}`)) as unknown[]
        );
        expect({ table, rows: rows.length }).toEqual({ table, rows: 0 });
      }

      const moved = (await asActor(
        TENANT_B,
        other.userId,
        async (tx) =>
          await tx`UPDATE awcms_hr_payroll_runs SET status = 'cancelled',
                   cancel_reason_code = 'x' WHERE id = ${run} RETURNING id`
      )) as unknown[];
      expect(moved).toHaveLength(0);

      await assertRejected(
        createRun(TENANT_B, other.userId, period),
        /period was not found/
      );
      const theirs = await createPeriod(TENANT_B, other.userId, "2099-01");
      const theirRun = await createRun(TENANT_B, other.userId, theirs);
      const theirEmployee = await seedEmployment(TENANT_B);
      await assertRejected(
        addLine(TENANT_B, other.userId, run, theirEmployee),
        /run was not found/
      );
      await assertRejected(
        addLine(TENANT_B, other.userId, theirRun, employee),
        /employment was not found/
      );
      await assertRejected(
        addLine(TENANT_B, other.userId, theirRun, theirEmployee, {
          kind: "deduction",
          deductionTypeId: type,
          evidenceRef: "doc:1"
        }),
        /deduction type/
      );
    });

    test("SOD21: a relaxed tenant does not relax another one", async () => {
      await setMode(TENANT_A, carol.userId, "relaxed");
      const [ann, ben] = [await seedLogin(TENANT_B), await seedLogin(TENANT_B)];
      const theirs = await createPeriod(TENANT_B, ann.userId, "2099-01");
      const run = await createRun(TENANT_B, ann.userId, theirs);
      await addLine(TENANT_B, ann.userId, run, await seedEmployment(TENANT_B));
      await move(TENANT_B, ann.userId, run, CALCULATE);
      await move(TENANT_B, ben.userId, run, approve(1));

      expect((await readRun(run)).sod_mode).toBe("strict");
      await assertRejected(
        move(TENANT_B, ann.userId, run, finalize(1)),
        /cannot finalize/
      );
    });
  });

  describe("segregation of duties, strict", () => {
    test("SOD1 and SOD6: three people carry a run to paid; the approver may finalize", async () => {
      const run = await runAt("paid");

      expect(await readRun(run)).toMatchObject({
        status: "paid",
        sod_mode: "strict",
        created_by: alice.userId,
        calculated_by: alice.userId,
        approved_by: bob.userId,
        finalized_by: bob.userId,
        paid_by: carol.userId,
        cancelled_by: null
      });
    });

    test("SOD2: whoever calculated does not approve", async () => {
      const run = await runAt("calculated");
      await assertRejected(
        move(TENANT_A, alice.userId, run, approve(1)),
        /cannot approve/
      );
      expect(await statusOf(run)).toBe("calculated");
    });

    test("SOD3 and SOD4: neither the approver nor the calculator pays, from no login of theirs", async () => {
      const run = await runAt("approved");
      // Finalized by a fourth person, so that only the named pair is left.
      const dave = await seedLogin(TENANT_A);
      await move(TENANT_A, dave.userId, run, finalize(1));

      // The person, not the login: a second login of each is refused as well.
      const bobAgain = await seedLogin(TENANT_A, bob.profileId);
      const aliceAgain = await seedLogin(TENANT_A, alice.profileId);
      for (const approver of [bob, bobAgain]) {
        await assertRejected(
          move(TENANT_A, approver.userId, run, PAY),
          /approved it cannot pay/
        );
      }
      for (const calculator of [alice, aliceAgain]) {
        await assertRejected(
          move(TENANT_A, calculator.userId, run, PAY),
          /calculated it cannot pay/
        );
      }
      expect(await statusOf(run)).toBe("finalized");
    });

    test("SOD5: the calculator does not finalize, and whoever finalized does not pay", async () => {
      const run = await runAt("approved");
      await assertRejected(
        move(TENANT_A, alice.userId, run, finalize(1)),
        /cannot finalize/
      );
      await move(TENANT_A, carol.userId, run, finalize(1));
      await assertRejected(
        move(TENANT_A, carol.userId, run, PAY),
        /finalized it cannot pay/
      );
    });

    test("a second login is the same person, by profile and by principal", async () => {
      const sameProfile = await seedLogin(TENANT_A, alice.profileId);
      const samePrincipal = await seedLogin(TENANT_A);
      await shareAPrincipal(alice, samePrincipal);
      const run = await runAt("calculated");

      for (const other of [sameProfile, samePrincipal]) {
        await assertRejected(
          move(TENANT_A, other.userId, run, approve(1)),
          /cannot approve/
        );
      }

      await move(TENANT_A, bob.userId, run, approve(1));
      for (const other of [sameProfile, samePrincipal]) {
        await assertRejected(
          move(TENANT_A, other.userId, run, finalize(1)),
          /cannot finalize/
        );
      }

      const bobAgain = await seedLogin(TENANT_A, bob.profileId);
      await move(TENANT_A, bob.userId, run, finalize(1));
      await assertRejected(
        move(TENANT_A, bobAgain.userId, run, PAY),
        /cannot pay/
      );
    });

    test("whoever wrote a line prepared the run, also when somebody else calculated it", async () => {
      const run = await createRun(TENANT_A, alice.userId, period);
      await addLine(TENANT_A, bob.userId, run, employee);
      await move(TENANT_A, alice.userId, run, CALCULATE);

      await assertRejected(
        move(TENANT_A, bob.userId, run, approve(1)),
        /cannot approve/
      );
      await move(TENANT_A, carol.userId, run, approve(1));
      await assertRejected(
        move(TENANT_A, bob.userId, run, finalize(1)),
        /cannot finalize/
      );
    });

    test("whoever removed a line prepared the run, and so did the author of a removed line", async () => {
      const type = await publishedType();
      const run = await createRun(TENANT_A, alice.userId, period);
      await addLine(TENANT_A, alice.userId, run, employee);
      const deduction = await addLine(TENANT_A, carol.userId, run, employee, {
        kind: "deduction",
        element: "loan",
        amount: "10",
        deductionTypeId: type,
        evidenceRef: "doc:1"
      });
      await removeLines(TENANT_A, bob.userId, `id = '${deduction}'`);
      await move(TENANT_A, alice.userId, run, CALCULATE);
      const bobAgain = await seedLogin(TENANT_A, bob.profileId);

      for (const person of [bob, bobAgain, carol]) {
        await assertRejected(
          move(TENANT_A, person.userId, run, approve(1)),
          /cannot approve/
        );
      }
      const dave = await seedLogin(TENANT_A);
      await move(TENANT_A, dave.userId, run, approve(1));
      await assertRejected(
        move(TENANT_A, bob.userId, run, finalize(1)),
        /cannot finalize/
      );
    });
  });

  describe("segregation of duties, relaxed and switched", () => {
    test("SOD7: the calculator may finalize and pay", async () => {
      await setMode(TENANT_A, carol.userId, "relaxed");
      const run = await runAt("approved");
      await move(TENANT_A, alice.userId, run, finalize(1));
      await move(TENANT_A, alice.userId, run, PAY);

      expect(await readRun(run)).toMatchObject({
        status: "paid",
        sod_mode: "relaxed",
        finalized_by: alice.userId,
        paid_by: alice.userId
      });
      const events = (await getAdminSql()`
        SELECT DISTINCT sod_mode FROM awcms_hr_payroll_run_events
        WHERE run_id = ${run} AND to_status <> 'draft'
      `) as unknown[];
      expect(events).toEqual([{ sod_mode: "relaxed" }]);
    });

    test("SOD8 and SOD9: the approver stays a different person from calculator and payer", async () => {
      await setMode(TENANT_A, carol.userId, "relaxed");
      const run = await runAt("calculated");
      await assertRejected(
        move(TENANT_A, alice.userId, run, approve(1)),
        /cannot approve/
      );
      await move(TENANT_A, bob.userId, run, approve(1));
      await move(TENANT_A, alice.userId, run, finalize(1));
      await assertRejected(
        move(TENANT_A, bob.userId, run, PAY),
        /approved it cannot pay/
      );
    });

    test("SOD10: a run calculated in strict mode stays strict after the tenant relaxes", async () => {
      const run = await runAt("approved");
      await setMode(TENANT_A, carol.userId, "relaxed");
      await assertRejected(
        move(TENANT_A, alice.userId, run, finalize(1)),
        /cannot finalize/
      );
      await move(TENANT_A, bob.userId, run, finalize(1));
      await assertRejected(
        move(TENANT_A, alice.userId, run, PAY),
        /cannot pay/
      );
      expect((await readRun(run)).sod_mode).toBe("strict");
    });

    test("SOD11: a run calculated in relaxed mode keeps it after the tenant tightens", async () => {
      await setMode(TENANT_A, carol.userId, "relaxed");
      const run = await runAt("calculated");
      await setMode(TENANT_A, carol.userId, "strict");
      await assertRejected(
        move(TENANT_A, alice.userId, run, approve(1)),
        /cannot approve/
      );
      await move(TENANT_A, bob.userId, run, approve(1));
      await move(TENANT_A, alice.userId, run, finalize(1));
      expect((await readRun(run)).sod_mode).toBe("relaxed");
    });

    test("SOD12: the mode of a run is written by the database only; a recalculation reads it again", async () => {
      const run = await runAt("calculated");
      for (const change of [
        "sod_mode = 'relaxed'",
        `${CALCULATE}, sod_mode = 'relaxed'`,
        `${approve(1)}, sod_mode = 'relaxed'`
      ]) {
        await assertRejected(
          move(TENANT_A, bob.userId, run, change),
          /written by the database only/
        );
      }

      await setMode(TENANT_A, carol.userId, "relaxed");
      await move(TENANT_A, alice.userId, run, CALCULATE);
      expect(await readRun(run)).toMatchObject({
        sod_mode: "relaxed",
        revision: 2
      });
    });

    test("the table itself refuses the pairs, not only the trigger", async () => {
      const run = await runAt("paid");
      // The owner of the tables could switch a trigger off; the constraints stay.
      const attempt = (change: string) =>
        getOwnerSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
          await tx.unsafe(`ALTER TABLE ${RUNS} DISABLE TRIGGER USER`);
          await tx.unsafe(`UPDATE ${RUNS} SET ${change} WHERE id = '${run}'`);
        });

      await assertRejected(
        attempt(`approved_by = calculated_by`),
        /approver_not_calculator_check/
      );
      await assertRejected(
        attempt(`approved_by = paid_by`),
        /approver_not_payer_check/
      );
      await assertRejected(
        attempt(`finalized_by = calculated_by`),
        /strict_finalizer_not_calculator_check/
      );
      await assertRejected(
        attempt(`paid_by = calculated_by`),
        /strict_payer_not_calculator_check/
      );
      await assertRejected(
        attempt(`paid_by = finalized_by, approved_by = '${alice.userId}',
                 calculated_by = '${carol.userId}'`),
        /strict_payer_not_finalizer_check/
      );
    });
  });

  describe("nobody moves a run that pays them (PS-01, SOD23)", () => {
    for (const mode of ["strict", "relaxed"] as const) {
      test(`calculate, approve, finalize and pay are refused in ${mode} mode`, async () => {
        await setMode(TENANT_A, carol.userId, mode);
        const dave = await seedLogin(TENANT_A);
        const own = await seedEmployment(TENANT_A, {
          profileId: dave.profileId,
          userId: dave.userId
        });
        const run = await runAt("draft", { employment: own });
        // A second employee, so the payee is one of several.
        await addLine(TENANT_A, alice.userId, run, employee);

        const steps: [string, string][] = [
          [alice.userId, CALCULATE],
          [bob.userId, approve(1)],
          [bob.userId, finalize(1)],
          [carol.userId, PAY]
        ];
        for (const [actor, change] of steps) {
          const before = await statusOf(run);
          await assertRejected(
            move(TENANT_A, dave.userId, run, change),
            /pays the person who acts/
          );
          expect(await statusOf(run)).toBe(before);
          await move(TENANT_A, actor, run, change);
        }
      });
    }

    test("the payee is known by profile, by a second login and by the login of the line", async () => {
      const dave = await seedLogin(TENANT_A);
      const own = await seedEmployment(TENANT_A, {
        profileId: dave.profileId
      });
      const alias = await seedLogin(TENANT_A);
      await shareAPrincipal(dave, alias);
      const run = await runAt("draft", { employment: own });

      for (const person of [dave, alias]) {
        await assertRejected(
          move(TENANT_A, person.userId, run, CALCULATE),
          /pays the person who acts/
        );
      }

      // Linked to Erin when the line was written, to nobody she knows today.
      const erin = await seedLogin(TENANT_A);
      const linked = await seedEmployment(TENANT_A, {
        profileId: erin.profileId,
        userId: erin.userId
      });
      await addLine(TENANT_A, alice.userId, run, linked);
      const other = await seedProfile(TENANT_A);
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_hr_employments
          SET profile_id = ${other}, tenant_user_id = NULL, last_tenant_user_id = NULL
          WHERE id = ${linked}`;
      });
      await assertRejected(
        move(TENANT_A, erin.userId, run, CALCULATE),
        /pays the person who acts/
      );
    });

    test("nobody writes or removes a line of their own", async () => {
      const own = await seedEmployment(TENANT_A, {
        profileId: carol.profileId,
        userId: carol.userId
      });
      const run = await runAt("draft");
      await assertRejected(
        addLine(TENANT_A, carol.userId, run, own),
        /pays the person who acts/
      );
      const line = await addLine(TENANT_A, alice.userId, run, own);
      await assertRejected(
        removeLines(TENANT_A, carol.userId, `id = '${line}'`),
        /pays the person who acts/
      );
    });
  });

  describe("an approval counts for the figures that were read (PS-03)", () => {
    test("SOD28: an older revision is refused, the current one is accepted", async () => {
      const run = await runAt("calculated");
      await move(TENANT_A, alice.userId, run, CALCULATE);

      for (const revision of [1, 3]) {
        await assertRejected(
          move(TENANT_A, bob.userId, run, approve(revision)),
          /calculation revision/
        );
      }
      await assertRejected(
        move(TENANT_A, bob.userId, run, "status = 'approved'"),
        /calculation revision/
      );
      expect(await statusOf(run)).toBe("calculated");
      await move(TENANT_A, bob.userId, run, approve(2));
      await assertRejected(
        move(TENANT_A, bob.userId, run, finalize(1)),
        /calculation revision/
      );
      await move(TENANT_A, bob.userId, run, finalize(2));
    });

    test("a line added or removed after the calculation blocks the approval", async () => {
      const run = await runAt("calculated");
      const extra = await addLine(TENANT_A, alice.userId, run, employee, {
        amount: "0.0001",
        element: "bonus"
      });
      await assertRejected(
        move(TENANT_A, bob.userId, run, approve(1)),
        /changed after the calculation/
      );
      await move(TENANT_A, alice.userId, run, CALCULATE);
      await removeLines(TENANT_A, alice.userId, `id = '${extra}'`);
      await assertRejected(
        move(TENANT_A, bob.userId, run, approve(2)),
        /changed after the calculation/
      );
    });

    test("a line that was swapped for one of the same amount blocks it too", async () => {
      const run = await runAt("calculated");
      const other = await seedEmployment(TENANT_A);
      await asActor(TENANT_A, alice.userId, async (tx) => {
        await removeLinesIn(tx, `run_id = '${run}'`);
        await insertLine(tx, TENANT_A, run, other);
      });
      await assertRejected(
        move(TENANT_A, bob.userId, run, approve(1)),
        /changed after the calculation/
      );
    });

    test("a line written again word for word by somebody else blocks it too, and both stay known", async () => {
      const run = await runAt("calculated");
      await asActor(TENANT_A, carol.userId, async (tx) => {
        await removeLinesIn(tx, `run_id = '${run}'`);
        await insertLine(tx, TENANT_A, run, employee);
      });
      await assertRejected(
        move(TENANT_A, bob.userId, run, approve(1)),
        /changed after the calculation/
      );
      const rows = (await getAdminSql()`
        SELECT created_by, removed_by, removed_at IS NULL AS live
        FROM awcms_hr_payroll_run_lines WHERE run_id = ${run} ORDER BY created_at
      `) as unknown[];
      expect(rows).toEqual([
        { created_by: alice.userId, removed_by: carol.userId, live: false },
        { created_by: carol.userId, removed_by: null, live: true }
      ]);
    });

    test("a removed line counts nowhere: not in the figures, not as a payee, not for another run", async () => {
      const own = await seedEmployment(TENANT_A, {
        profileId: bob.profileId,
        userId: bob.userId
      });
      const run = await createRun(TENANT_A, alice.userId, period);
      await addLine(TENANT_A, alice.userId, run, employee);
      await addLine(TENANT_A, alice.userId, run, own, { amount: "77" });
      await removeLines(TENANT_A, alice.userId, `employment_id = '${own}'`);
      // It would leave the employee less than nothing, and its type is withdrawn.
      const type = await publishedType();
      const loan = await addLine(TENANT_A, alice.userId, run, employee, {
        kind: "deduction",
        element: "loan",
        amount: "5000",
        deductionTypeId: type,
        evidenceRef: "doc:1"
      });
      await removeLines(TENANT_A, alice.userId, `id = '${loan}'`);
      await decideDeductionType(TENANT_A, bob.userId, type, "retired");
      await move(TENANT_A, alice.userId, run, CALCULATE);

      expect(await readRun(run)).toMatchObject({
        line_count: 1,
        employee_count: 1,
        gross: "1000.0000"
      });
      // Bob is not paid by this run any more, and may be paid by another one.
      await move(TENANT_A, bob.userId, run, approve(1));
      const second = await createRun(TENANT_A, alice.userId, period);
      await addLine(TENANT_A, alice.userId, second, own);
      await move(TENANT_A, alice.userId, second, CALCULATE);
      const third = await createRun(TENANT_A, alice.userId, period);
      const gone = await addLine(TENANT_A, alice.userId, third, own);
      await addLine(
        TENANT_A,
        alice.userId,
        third,
        await seedEmployment(TENANT_A)
      );
      await removeLines(TENANT_A, alice.userId, `id = '${gone}'`);
      await move(TENANT_A, alice.userId, third, CALCULATE);
    });

    test("figures changed behind the triggers block the approval, the finalization and the payment", async () => {
      const dave = await seedLogin(TENANT_A);
      const steps: ["calculated" | "approved" | "finalized", string][] = [
        ["calculated", approve(1)],
        ["approved", finalize(1)],
        ["finalized", PAY]
      ];
      for (const [status, change] of steps) {
        for (const [table, corruption] of [
          [LINES, "amount = amount + 1"],
          [RUNS, "gross_total = gross_total + 1, net_total = net_total + 1"]
        ]) {
          const run = await runAt(status);
          await getAdminSql().begin(async (tx) => {
            await tx.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
            await tx.unsafe(
              `UPDATE ${table} SET ${corruption}
               WHERE ${table === RUNS ? "id" : "run_id"} = '${run}'`
            );
            await tx.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
          });
          await assertRejected(
            move(TENANT_A, dave.userId, run, change),
            /changed after the calculation/
          );
        }
      }
    });

    test("an approval that starts while a line is written waits and is then refused", async () => {
      const run = await runAt("calculated");
      let written: () => void = () => {};
      const isWritten = new Promise<void>((resolve) => {
        written = resolve;
      });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const writing = asActor(TENANT_A, alice.userId, async (tx) => {
        await insertLine(tx, TENANT_A, run, employee, { element: "late" });
        written();
        await gate;
      });
      await isWritten;
      let settled = false;
      const approving = move(TENANT_A, bob.userId, run, approve(1)).then(
        () => "approved",
        (error: Error) => error.message
      );
      void approving.then(() => {
        settled = true;
      });
      await Bun.sleep(300);
      expect(settled).toBe(false);
      release();
      await writing;
      expect(await approving).toMatch(/changed after the calculation/);
    });

    test("a line that starts while the run is approved waits and is then refused", async () => {
      const run = await runAt("calculated");
      let approved: () => void = () => {};
      const isApproved = new Promise<void>((resolve) => {
        approved = resolve;
      });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const approving = asActor(TENANT_A, bob.userId, async (tx) => {
        await tx.unsafe(
          `UPDATE awcms_hr_payroll_runs SET ${approve(1)} WHERE id = '${run}'`
        );
        approved();
        await gate;
      });
      await isApproved;
      const writing = addLine(TENANT_A, alice.userId, run, employee).then(
        () => "written",
        (error: Error) => error.message
      );
      await Bun.sleep(300);
      release();
      await approving;
      expect(await writing).toMatch(/lines of a run in approved/);
    });

    test("an older snapshot is refused for a line and for a transition", async () => {
      const run = await runAt("calculated");
      const attempt = (actor: string, statement: string) =>
        getRuntimeSql().begin("isolation level repeatable read", async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
          await tx`SELECT set_config(${ACTOR_SETTING}, ${actor}, true)`;
          await tx.unsafe(statement);
        });

      await assertRejected(
        attempt(
          alice.userId,
          `INSERT INTO ${LINES} (tenant_id, run_id, employment_id, element_kind,
             element_code, amount, basis)
           VALUES ('${TENANT_A}', '${run}', '${employee}', 'earning', 'x', 1, 'fixed')`
        ),
        /READ COMMITTED/
      );
      await assertRejected(
        attempt(
          bob.userId,
          `UPDATE ${RUNS} SET ${approve(1)} WHERE id = '${run}'`
        ),
        /READ COMMITTED/
      );
    });
  });

  describe("the figures", () => {
    test("totals are exact where binary floats are not, and are the database's own", async () => {
      const type = await publishedType();
      const second = await seedEmployment(TENANT_A);
      const run = await createRun(TENANT_A, alice.userId, period);
      const lines: [string, Line][] = [
        [employee, { amount: "90071992547.4093" }],
        [employee, { amount: "0.1000", element: "bonus" }],
        [employee, { amount: "0.2000", element: "meal", units: "3" }],
        [
          employee,
          {
            kind: "deduction",
            amount: "0.3000",
            element: "loan",
            deductionTypeId: type,
            evidenceRef: "doc:loan-1"
          }
        ],
        [employee, { kind: "withholding", amount: "7.0001", element: "tax" }],
        [
          employee,
          { kind: "employer_contribution", amount: "5.5", element: "fund" }
        ],
        [second, { amount: "1.0001", workedMinutes: 480 }]
      ];
      for (const [employment, line] of lines) {
        await addLine(TENANT_A, alice.userId, run, employment, line);
      }
      await move(TENANT_A, alice.userId, run, CALCULATE);

      expect(await readRun(run)).toMatchObject({
        status: "calculated",
        revision: 1,
        line_count: 7,
        employee_count: 2,
        gross: "90071992548.7094",
        deductions: "0.3000",
        withholding: "7.0001",
        employer: "5.5000",
        net: "90071992541.4093",
        totals_digest: expect.stringMatching(/^[0-9a-f]{64}$/)
      });
    });

    test("the digest follows the lines: the same ones give the same, any other line gives another", async () => {
      const second = await seedEmployment(TENANT_A);
      const run = await createRun(TENANT_A, alice.userId, period);
      const digest = async () => {
        await move(TENANT_A, alice.userId, run, CALCULATE);

        return (await readRun(run)).totals_digest;
      };
      await addLine(TENANT_A, alice.userId, run, employee);
      await addLine(TENANT_A, alice.userId, run, second);
      const first = await digest();

      expect(await digest()).toBe(first);
      await removeLines(TENANT_A, alice.userId, `employment_id = '${second}'`);
      const without = await digest();
      await addLine(TENANT_A, alice.userId, run, second);

      expect(new Set([first, without, await digest()]).size).toBe(3);
    });

    test("a client can state no figure, no count, no revision and no digest", async () => {
      const run = await runAt("draft");
      for (const change of [
        "gross_total = 1",
        "net_total = 1",
        "deduction_total = 1",
        "withholding_total = 1",
        "employer_total = 1",
        "line_count = 9",
        "employee_count = 9",
        "calculation_revision = 9",
        "totals_digest = 'x'",
        "calculated_at = now()",
        `calculated_by = '${bob.userId}'`
      ]) {
        await assertRejected(
          move(TENANT_A, alice.userId, run, `${CALCULATE}, ${change}`),
          /written by the database only/
        );
      }
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_payroll_runs
              (tenant_id, period_id, kind, currency_code, net_total)
            VALUES (${TENANT_A}, ${period}, 'regular', 'XTS', 1)`
        ),
        /written by the database only/
      );
    });

    test("an empty run, and a run that pays somebody less than nothing, cannot be calculated", async () => {
      const empty = await createRun(TENANT_A, alice.userId, period);
      await assertRejected(
        move(TENANT_A, alice.userId, empty, CALCULATE),
        /has no lines/
      );

      // The other employee's pay must not hide it.
      const run = await runAt("draft", { line: { amount: "10" } });
      await addLine(TENANT_A, alice.userId, run, employee, {
        kind: "withholding",
        element: "tax",
        amount: "10.0001"
      });
      await addLine(
        TENANT_A,
        alice.userId,
        run,
        await seedEmployment(TENANT_A),
        { amount: "5000" }
      );
      await assertRejected(
        move(TENANT_A, alice.userId, run, CALCULATE),
        /less than nothing/
      );
    });

    test("NaN, infinity, negative and oversized amounts are refused", async () => {
      const run = await runAt("draft");
      for (const amount of ["NaN", "-0.0001", "1000000000000"]) {
        await assertRejected(
          addLine(TENANT_A, alice.userId, run, employee, { amount }),
          /run_lines_amount_check/
        );
      }
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, { amount: "Infinity" }),
        /amount_check|overflow/
      );
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, { units: "NaN" }),
        /run_lines_inputs_check/
      );
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, { workedMinutes: -1 }),
        /run_lines_inputs_check/
      );
      for (const line of [{ element: "Base pay" }, { basis: "Per hour" }]) {
        await assertRejected(
          addLine(TENANT_A, alice.userId, run, employee, line),
          /run_lines_codes_check/
        );
      }
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, { kind: "bonus" }),
        /element_kind_check/
      );
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, { kind: "recovery" }),
        /negations and claims belong to a reversal/
      );
    });

    test("one regular run per employee and period; an off-cycle run is an addition", async () => {
      const first = await createRun(TENANT_A, alice.userId, period);
      const second = await createRun(TENANT_A, alice.userId, period);
      expect((await readRun(second)).run_no).toBe(
        Number((await readRun(first)).run_no) + 1
      );
      await addLine(TENANT_A, alice.userId, first, employee);
      await addLine(TENANT_A, alice.userId, second, employee);
      await move(TENANT_A, alice.userId, first, CALCULATE);
      await assertRejected(
        move(TENANT_A, alice.userId, second, CALCULATE),
        /another regular run of this period/
      );
      await runAt("calculated");

      await move(TENANT_A, alice.userId, first, cancel());
      await move(TENANT_A, alice.userId, second, CALCULATE);
    });
  });

  describe("lines", () => {
    test("a line names a live employment that started by the end of the period", async () => {
      const run = await runAt("draft");
      const later = await seedEmployment(TENANT_A, { hiredOn: "2099-02-01" });
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, later),
        /employment/
      );
      await getAdminSql()`
        UPDATE awcms_hr_employments SET deleted_at = now() WHERE id = ${employee}
      `;
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee),
        /employment/
      );
    });

    test("a compensation version on a line is approved, in force by then, of that person and that currency", async () => {
      const approvedVersion = async (
        employment: string,
        from: string,
        currency = "XTS",
        decide = true
      ) => {
        const id = await asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            (
              (await tx`
                INSERT INTO awcms_hr_compensation
                  (tenant_id, employment_id, effective_from, pay_basis, base_amount, currency_code)
                VALUES (${TENANT_A}, ${employment}, ${from}::date, 'monthly', 1, ${currency})
                RETURNING id
              `) as { id: string }[]
            )[0]!.id
        );
        if (decide) {
          await asActor(
            TENANT_A,
            bob.userId,
            async (tx) =>
              await tx`UPDATE awcms_hr_compensation SET status = 'approved' WHERE id = ${id}`
          );
        }

        return id;
      };
      const run = await runAt("draft");
      const other = await seedEmployment(TENANT_A);
      const good = await approvedVersion(employee, "2099-01-01");
      await addLine(TENANT_A, alice.userId, run, employee, {
        compensationId: good
      });

      for (const bad of [
        await approvedVersion(other, "2099-01-01"),
        await approvedVersion(employee, "2099-02-01"),
        await approvedVersion(employee, "2099-01-02", "XXX"),
        await approvedVersion(employee, "2099-01-03", "XTS", false)
      ]) {
        await assertRejected(
          addLine(TENANT_A, alice.userId, run, employee, {
            compensationId: bad
          }),
          /compensation version/
        );
      }
    });

    test("a line is removed and written again, never edited, and carries the stamps of the database", async () => {
      const run = await runAt("draft");
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_run_lines SET amount = 1 WHERE run_id = ${run}`
        ),
        // The runtime role holds UPDATE since `sql/1530`: the guard is what refuses.
        /never edited/
      );
      await assertRejected(
        withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
          await tx`SELECT set_config(${ACTOR_SETTING}, ${alice.userId}, true)`;
          await tx`UPDATE awcms_hr_payroll_run_lines SET amount = 1 WHERE run_id = ${run}`;
        }),
        /never edited/
      );
      for (const stamp of [
        "created_by",
        "payee_tenant_user_id",
        "removed_by"
      ]) {
        await assertRejected(
          asActor(
            TENANT_A,
            alice.userId,
            async (tx) =>
              await tx.unsafe(
                `INSERT INTO ${LINES} (tenant_id, run_id, employment_id, element_kind,
                   element_code, amount, basis, ${stamp})
                 VALUES ('${TENANT_A}', '${run}', '${employee}', 'earning', 'x', 1,
                         'fixed', '${bob.userId}')`
              )
          ),
          /written by the database only/
        );
      }
      const rows = (await getAdminSql()`
        SELECT created_by FROM awcms_hr_payroll_run_lines WHERE run_id = ${run}
      `) as unknown[];
      expect(rows).toEqual([{ created_by: alice.userId }]);
    });

    test("a removal is stamped once by the database and is never undone or repeated", async () => {
      const run = await runAt("draft");
      const asOwner = (change: string) =>
        withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
          await tx`SELECT set_config(${ACTOR_SETTING}, ${bob.userId}, true)`;
          await tx.unsafe(
            `UPDATE ${LINES} SET ${change} WHERE run_id = '${run}'`
          );
        });

      for (const change of [
        "removed_at = NULL",
        `removed_at = now(), removed_by = '${carol.userId}'`,
        "removed_at = now(), amount = 1"
      ]) {
        await assertRejected(asOwner(change), /never edited/);
      }
      await asOwner("removed_at = '2001-01-01'");
      const rows = (await getAdminSql()`
        SELECT removed_by, removed_at > now() - interval '1 hour' AS fresh
        FROM awcms_hr_payroll_run_lines WHERE run_id = ${run}
      `) as unknown[];
      expect(rows).toEqual([{ removed_by: bob.userId, fresh: true }]);

      for (const change of [
        "removed_at = now()",
        "removed_at = NULL, removed_by = NULL"
      ]) {
        await assertRejected(asOwner(change), /was removed/);
      }
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`DELETE FROM awcms_hr_payroll_run_lines WHERE run_id = ${run}`
        ),
        /permission denied/
      );
      await assertRejected(
        move(TENANT_A, alice.userId, run, CALCULATE),
        /no lines/
      );
    });

    test("from the approval on, no line is added or removed", async () => {
      for (const status of ["approved", "finalized", "paid"] as const) {
        const run = await runAt(status);
        await assertRejected(
          addLine(TENANT_A, alice.userId, run, employee),
          new RegExp(`lines of a run in ${status}`)
        );
        await assertRejected(
          removeLines(TENANT_A, alice.userId, `run_id = '${run}'`),
          new RegExp(`lines of a run in ${status}`)
        );
      }

      const cancelled = await runAt("calculated");
      await move(TENANT_A, alice.userId, cancelled, cancel());
      await assertRejected(
        addLine(TENANT_A, alice.userId, cancelled, employee),
        /lines of a run in cancelled/
      );
    });
  });

  describe("deductions carry a legal ground and evidence", () => {
    test("a deduction names a published type; no other kind has one", async () => {
      const run = await runAt("draft");
      const type = await publishedType();
      const draft = await draftDeductionType(TENANT_A, alice.userId, {
        code: "uniform"
      });

      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, { kind: "deduction" }),
        /deduction_type_check/
      );
      for (const kind of ["earning", "withholding", "employer_contribution"]) {
        await assertRejected(
          addLine(TENANT_A, alice.userId, run, employee, {
            kind,
            deductionTypeId: type,
            evidenceRef: "doc:1"
          }),
          /deduction_type_check/
        );
      }
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, {
          kind: "deduction",
          deductionTypeId: draft,
          evidenceRef: "doc:1"
        }),
        /not a published deduction type/
      );
      await decideDeductionType(TENANT_A, bob.userId, type, "retired");
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, {
          kind: "deduction",
          deductionTypeId: type,
          evidenceRef: "doc:1"
        }),
        /not a published deduction type/
      );
    });

    test("evidence is on the type or on every line, as the type says", async () => {
      const run = await runAt("draft");
      const perLine = await publishedType();
      const perType = await publishedType({ code: "union_fee", scope: "type" });

      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, {
          kind: "deduction",
          deductionTypeId: perLine
        }),
        /needs its own evidence/
      );
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, {
          kind: "deduction",
          deductionTypeId: perLine,
          evidenceRef: "Letter of Someone"
        }),
        /evidence_check/
      );
      await assertRejected(
        addLine(TENANT_A, alice.userId, run, employee, {
          evidenceRef: "doc:1"
        }),
        /evidence_check/
      );
      for (const line of [
        { deductionTypeId: perLine, evidenceRef: "doc:loan-1" },
        { deductionTypeId: perType }
      ]) {
        await addLine(TENANT_A, alice.userId, run, employee, {
          kind: "deduction",
          amount: "1",
          ...line
        });
      }
    });

    test("a type that was withdrawn after the calculation blocks the approval", async () => {
      const type = await publishedType();
      const run = await runAt("draft");
      await addLine(TENANT_A, alice.userId, run, employee, {
        kind: "deduction",
        amount: "1",
        deductionTypeId: type,
        evidenceRef: "doc:1"
      });
      await move(TENANT_A, alice.userId, run, CALCULATE);
      await decideDeductionType(TENANT_A, bob.userId, type, "retired");
      await assertRejected(
        move(TENANT_A, bob.userId, run, approve(1)),
        /withdrawn deduction type/
      );
    });

    test("a type needs a ground and evidence of the right shape", async () => {
      for (const [values, expected] of [
        [{ ground: "" }, /legal_ground_check/],
        [{ ground: "  padded" }, /legal_ground_check/],
        [{ ground: "line\nbreak" }, /legal_ground_check/],
        [{ code: "Staff Loan" }, /code_check/],
        [{ scope: "sometimes" }, /evidence_scope_check|evidence_check/],
        [{ scope: "line", evidenceRef: "doc:1" }, /evidence_check/],
        [{ scope: "type", evidenceRef: "two words" }, /evidence_check/]
      ] as const) {
        await assertRejected(
          draftDeductionType(TENANT_A, alice.userId, values),
          expected
        );
      }
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_payroll_deduction_types
              (tenant_id, code, legal_ground, evidence_scope)
            VALUES (${TENANT_A}, 'fee', 'Invented Act, article 1', 'type')`
        ),
        /evidence_check/
      );
    });

    test("one person drafts, another publishes; versions are numbered and never edited", async () => {
      const id = await draftDeductionType(TENANT_A, alice.userId);
      const alias = await seedLogin(TENANT_A, alice.profileId);
      for (const person of [alice, alias]) {
        await assertRejected(
          decideDeductionType(TENANT_A, person.userId, id, "published"),
          /drafted it cannot publish/
        );
      }
      await decideDeductionType(TENANT_A, bob.userId, id, "published");

      const next = await draftDeductionType(TENANT_A, alice.userId, {
        ground: "Invented Act, article 2"
      });
      await assertRejected(
        decideDeductionType(TENANT_A, bob.userId, next, "published"),
        /awcms_hr_payroll_deduction_types_published_key|duplicate key/
      );
      await decideDeductionType(TENANT_A, bob.userId, id, "retired");
      await decideDeductionType(TENANT_A, bob.userId, next, "published");
      const rows = (await getAdminSql()`
        SELECT version, status, created_by, published_by, retired_by
        FROM awcms_hr_payroll_deduction_types ORDER BY version
      `) as unknown[];
      expect(rows).toEqual([
        {
          version: 1,
          status: "retired",
          created_by: alice.userId,
          published_by: bob.userId,
          retired_by: bob.userId
        },
        {
          version: 2,
          status: "published",
          created_by: alice.userId,
          published_by: bob.userId,
          retired_by: null
        }
      ]);

      for (const change of [
        "legal_ground = 'Invented Act, article 3'",
        "code = 'other'",
        "version = 7",
        "status = 'retired', legal_ground = 'Invented Act, article 3'"
      ]) {
        await assertRejected(
          asActor(
            TENANT_A,
            bob.userId,
            async (tx) =>
              await tx.unsafe(
                `UPDATE ${DEDUCTION_TYPES} SET ${change} WHERE id = '${next}'`
              )
          ),
          /immutable/
        );
      }
      for (const [target, status] of [
        [id, "published"],
        [id, "draft"],
        [next, "draft"]
      ]) {
        await assertRejected(
          decideDeductionType(
            TENANT_A,
            bob.userId,
            target!,
            status as "published"
          ),
          /not a permitted transition/
        );
      }
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx.unsafe(
              `UPDATE ${DEDUCTION_TYPES} SET status = 'retired',
               retired_by = '${bob.userId}' WHERE id = '${next}'`
            )
        ),
        /written by the database only/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_payroll_deduction_types
              (tenant_id, code, legal_ground, evidence_scope, version)
            VALUES (${TENANT_A}, 'fee', 'Invented Act, article 1', 'line', 9)`
        ),
        /written by the database only/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_payroll_deduction_types
              (tenant_id, code, legal_ground, evidence_scope, status)
            VALUES (${TENANT_A}, 'fee', 'Invented Act, article 1', 'line', 'published')`
        ),
        /born a draft/
      );
    });
  });

  describe("states, stamps and periods", () => {
    test("only the listed steps exist", async () => {
      const allowed: Record<string, string[]> = {
        draft: ["calculated", "cancelled"],
        calculated: ["calculated", "approved", "cancelled"],
        approved: ["finalized", "cancelled"],
        finalized: ["paid"],
        paid: []
      };
      const change: Record<string, string> = {
        draft: "status = 'draft'",
        calculated: CALCULATE,
        approved: approve(1),
        finalized: finalize(1),
        paid: PAY,
        cancelled: cancel()
      };
      const dave = await seedLogin(TENANT_A);

      for (const [from, targets] of Object.entries(allowed)) {
        for (const to of Object.keys(change)) {
          if (targets.includes(to)) continue;
          const run = await runAt(from as "draft");
          await assertRejected(
            move(TENANT_A, dave.userId, run, change[to]!),
            /not a permitted transition/
          );
          expect(await statusOf(run)).toBe(from);
        }
      }

      const run = await runAt("approved");
      await move(TENANT_A, dave.userId, run, cancel());
      for (const to of Object.keys(change)) {
        await assertRejected(
          move(TENANT_A, dave.userId, run, change[to]!),
          /not a permitted transition/
        );
      }
    });

    test("a run is born an empty draft of an open period", async () => {
      await assertRejected(
        createRun(TENANT_A, alice.userId, period, { kind: "bonus" }),
        /kind_check/
      );
      await assertRejected(
        createRun(TENANT_A, alice.userId, period, { kind: "reversal" }),
        /runs_reversal_check/
      );
      await assertRejected(
        createRun(TENANT_A, alice.userId, period, { currency: "xts" }),
        /currency_check/
      );
      for (const [column, value, expected] of [
        ["status", "'calculated'", /born a draft/],
        ["created_by", `'${bob.userId}'`, /written by the database only/],
        ["run_no", "7", /written by the database only/],
        ["sod_mode", "'relaxed'", /written by the database only/],
        ["paid_by", `'${bob.userId}'`, /written by the database only/]
      ] as const) {
        await assertRejected(
          asActor(
            TENANT_A,
            alice.userId,
            async (tx) =>
              await tx.unsafe(
                `INSERT INTO ${RUNS} (tenant_id, period_id, kind, currency_code, ${column})
                 VALUES ('${TENANT_A}', '${period}', 'regular', 'XTS', ${value})`
              )
          ),
          expected
        );
      }
    });

    test("without an actor nothing is written", async () => {
      const run = await runAt("calculated");
      const type = await draftDeductionType(TENANT_A, alice.userId);
      for (const attempt of [
        () => createRun(TENANT_A, null, period),
        () => addLine(TENANT_A, null, run, employee),
        () => removeLines(TENANT_A, null, `run_id = '${run}'`),
        () => move(TENANT_A, null, run, approve(1)),
        () => move(TENANT_A, null, run, cancel()),
        () => draftDeductionType(TENANT_A, null, { code: "fee" }),
        () => decideDeductionType(TENANT_A, null, type, "published")
      ]) {
        await assertRejected(attempt(), /no actor/);
      }
    });

    test("a stamp or a fact sent with a step is refused, for the owner role as well", async () => {
      const run = await runAt("calculated");
      for (const change of [
        `approved_by = '${carol.userId}'`,
        "approved_at = now()",
        "created_at = now()",
        "run_no = 9",
        "currency_code = 'XXX'",
        "kind = 'regular'",
        `period_id = '${period}', employee_count = 9`,
        "finalized_revision = 1",
        "cancel_reason_code = 'x'"
      ]) {
        await assertRejected(
          move(TENANT_A, bob.userId, run, `${approve(1)}, ${change}`),
          /written by the database only/
        );
      }
      await assertRejected(
        withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
          await tx`SELECT set_config(${ACTOR_SETTING}, ${bob.userId}, true)`;
          await tx.unsafe(
            `UPDATE ${RUNS} SET ${approve(1)}, net_total = 1 WHERE id = '${run}'`
          );
        }),
        /written by the database only/
      );
    });

    test("a cancellation needs a reason code", async () => {
      const run = await runAt("calculated");
      await assertRejected(
        move(TENANT_A, alice.userId, run, "status = 'cancelled'"),
        /cancel/
      );
      await assertRejected(
        move(TENANT_A, alice.userId, run, cancel("Because of Someone")),
        /reason_check/
      );
      await move(TENANT_A, alice.userId, run, cancel());
      expect(await readRun(run)).toMatchObject({
        status: "cancelled",
        cancelled_by: alice.userId
      });
    });

    test("no run starts in a locked period, and a period with an open run cannot be locked", async () => {
      for (const status of ["draft", "calculated", "approved"] as const) {
        const run = await runAt(status);
        await assertRejected(
          lockPeriod(TENANT_A, carol.userId, period),
          /still has an open run/
        );
        await move(TENANT_A, alice.userId, run, cancel());
      }
      await runAt("finalized");
      await runAt("paid");
      await lockPeriod(TENANT_A, carol.userId, period);
      await assertRejected(
        createRun(TENANT_A, alice.userId, period),
        /period is locked/
      );
    });

    test("a period that a run refers to is never voided, also when the run is cancelled", async () => {
      const run = await runAt("calculated");
      const voiding = () =>
        asActor(
          TENANT_A,
          carol.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_periods
                     SET status = 'voided', void_reason_code = 'typed_wrong_dates'
                     WHERE id = ${period} RETURNING id`
        );

      await assertRejected(voiding(), /a run refers to the period/);
      await move(TENANT_A, alice.userId, run, cancel());
      await assertRejected(voiding(), /a run refers to the period/);
    });

    test("a finalized run of a locked period can still be paid", async () => {
      const run = await runAt("finalized");
      await lockPeriod(TENANT_A, carol.userId, period);
      await move(TENANT_A, carol.userId, run, PAY);
    });

    test("a run that starts while the period is locked waits and is then refused", async () => {
      let locked: () => void = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const locking = asActor(TENANT_A, carol.userId, async (tx) => {
        await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${period}`;
        locked();
        await gate;
      });
      await isLocked;
      const starting = createRun(TENANT_A, alice.userId, period).then(
        () => "started",
        (error: Error) => error.message
      );
      await Bun.sleep(300);
      release();
      await locking;
      expect(await starting).toMatch(/period is locked/);
    });
  });

  describe("the event log", () => {
    test("every step is written once, with who and which revision, and no amount", async () => {
      const run = await runAt("calculated");
      await move(TENANT_A, alice.userId, run, CALCULATE);
      await move(TENANT_A, bob.userId, run, approve(2));
      await move(TENANT_A, carol.userId, run, cancel("wrong_period"));

      const rows = (await getAdminSql()`
        SELECT seq::int AS seq, from_status, to_status,
               calculation_revision::int AS revision, sod_mode,
               actor_tenant_user_id AS actor, reason_code
        FROM awcms_hr_payroll_run_events WHERE run_id = ${run} ORDER BY seq
      `) as unknown[];
      const event = (
        seq: number,
        from: string | null,
        to: string,
        revision: number,
        actor: Login,
        reason: string | null = null
      ) => ({
        seq,
        from_status: from,
        to_status: to,
        revision,
        sod_mode: revision === 0 ? null : "strict",
        actor: actor.userId,
        reason_code: reason
      });
      expect(rows).toEqual([
        event(1, null, "draft", 0, alice),
        event(2, "draft", "calculated", 1, alice),
        event(3, "calculated", "calculated", 2, alice),
        event(4, "calculated", "approved", 2, bob),
        event(5, "approved", "cancelled", 2, carol, "wrong_period")
      ]);
      const columns = (await getAdminSql()`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = ${EVENTS} AND data_type = 'numeric'
      `) as unknown[];
      expect(columns).toEqual([]);
    });

    test("only the run writes it, and nobody edits it", async () => {
      const run = await runAt("draft");
      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_payroll_run_events
              (tenant_id, run_id, from_status, to_status, calculation_revision,
               actor_tenant_user_id)
            VALUES (${TENANT_A}, ${run}, 'draft', 'paid', 0, ${bob.userId})`
        ),
        /written only by the run/
      );
      expect(await eventCount(run)).toBe(1);
      await assertRejected(
        withTenantOrThrow(
          getOwnerSql(),
          TENANT_A,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_run_events SET to_status = 'paid'`
        ),
        /append-only/
      );
    });

    test("a trigger on a table of the session cannot forge an event", async () => {
      const run = await runAt("calculated");
      const forge = (values: Partial<typeof truth>) => {
        const event = { ...truth, ...values };

        return asActor(TENANT_A, carol.userId, async (tx) => {
          await tx.unsafe(`CREATE TEMP TABLE lever (x int) ON COMMIT DROP`);
          await tx.unsafe(`
            CREATE FUNCTION pg_temp.pull() RETURNS trigger LANGUAGE plpgsql AS $f$
            BEGIN
              INSERT INTO public.${EVENTS}
                (tenant_id, run_id, seq, from_status, to_status,
                 calculation_revision, sod_mode, actor_tenant_user_id, reason_code)
              VALUES ('${TENANT_A}', '${run}', ${event.seq}, '${event.from}',
                      '${event.to}', ${event.revision}, '${event.mode}',
                      '${event.actor}', ${event.reason});
              RETURN NEW;
            END $f$`);
          await tx.unsafe(
            `CREATE TRIGGER pull BEFORE INSERT ON lever FOR EACH ROW EXECUTE FUNCTION pg_temp.pull()`
          );
          await tx.unsafe(`INSERT INTO lever VALUES (1)`);
          await tx.unsafe(`DROP FUNCTION pg_temp.pull() CASCADE`);
        });
      };
      const truth = {
        seq: 3,
        from: "calculated",
        to: "approved",
        revision: 1,
        mode: "strict",
        actor: bob.userId,
        reason: "NULL"
      };

      // The approval happens with the log switched off, so its event is missing and
      // only the comparison with the run stands between a forgery and the log.
      await getAdminSql().unsafe(
        `ALTER TABLE ${RUNS} DISABLE TRIGGER awcms_hr_payroll_runs_log`
      );
      try {
        await move(TENANT_A, bob.userId, run, approve(1));
      } finally {
        await getAdminSql().unsafe(
          `ALTER TABLE ${RUNS} ENABLE TRIGGER awcms_hr_payroll_runs_log`
        );
      }

      for (const forged of [
        { seq: 9 },
        { from: "draft" },
        { to: "finalized" },
        { revision: 2 },
        { mode: "relaxed" },
        { actor: carol.userId },
        { reason: "'x'" }
      ]) {
        await assertRejected(forge(forged), /written only by the run/);
      }
      expect(await eventCount(run)).toBe(2);

      // The truth passes once, and never a second time.
      await forge({});
      await assertRejected(
        forge({ seq: 4, from: "approved" }),
        /run_events_step_key/
      );
      expect(await eventCount(run)).toBe(3);
    });

    test("no column of an event takes free text, not from the owner of the tables either", async () => {
      const run = await runAt("draft");

      for (const [column, value] of [
        ["from_status", "'Invented Person'"],
        ["to_status", "'Invented Person'"],
        ["sod_mode", "'Invented Person'"],
        ["reason_code", "'Invented Person'"],
        ["seq", "0"],
        ["calculation_revision", "-1"]
      ]) {
        await assertRejected(
          getAdminSql().begin(async (tx) => {
            await tx`SET LOCAL session_replication_role = replica`;
            await tx.unsafe(
              `UPDATE ${EVENTS} SET ${column} = ${value} WHERE run_id = '${run}'`
            );
          }),
          /violates check constraint/
        );
      }
    });
  });

  test("nothing is deleted, not by the owner of the tables either", async () => {
    await publishedType();
    await runAt("paid");

    for (const table of TABLES) {
      const attempt = (sql: string) =>
        withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
          await tx`SELECT set_config(${ACTOR_SETTING}, ${alice.userId}, true)`;
          await tx.unsafe(sql);
        });

      await assertRejected(
        asActor(
          TENANT_A,
          alice.userId,
          async (tx) => await tx.unsafe(`DELETE FROM ${table}`)
        ),
        /permission denied/
      );
      await assertRejected(
        attempt(`DELETE FROM ${table}`),
        /never deleted|append-only/
      );
      await assertRejected(
        attempt(`TRUNCATE ${table} CASCADE`),
        /never deleted/
      );
    }
  });
});
