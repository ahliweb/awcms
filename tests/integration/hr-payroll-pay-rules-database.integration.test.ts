/**
 * Pay rule sets and versions against a real PostgreSQL, as the least-privilege
 * runtime role with FORCE RLS (Issue #958; docs/awcms/hr-payroll.md section 7.3).
 *
 * No route writes them yet, so the tests grant what the routes will need and
 * write the SQL a handler would. Every person, number and citation is invented.
 * Gated on `DATABASE_URL`.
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
  createPeriod,
  createRun,
  finalize,
  forbidRunWrites,
  move,
  PAY,
  seedEmployment,
  seedLogin,
  seedProfile,
  shareAPrincipal,
  type Login
} from "./hr-payroll-run-fixtures";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const TENANT_A = "a9580000-0000-4000-8000-00000000001a";
const TENANT_B = "a9580000-0000-4000-8000-00000000001b";

const SETS = "awcms_hr_pay_rule_sets";
const VERSIONS = "awcms_hr_pay_rule_versions";
const WRITES = [`INSERT, UPDATE ON ${SETS}`, `INSERT, UPDATE ON ${VERSIONS}`];

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll pay rules: database invariants (Issue #958)", () => {
  let author: Login;
  let publisher: Login;
  let shipped: { table: string; grantee: string; may: string }[] = [];

  beforeAll(async () => {
    await setupIntegrationDatabase();
    shipped = (await getAdminSql()`
      SELECT table_name AS table, grantee,
             string_agg(DISTINCT privilege_type, ',' ORDER BY privilege_type) AS may
      FROM information_schema.role_table_grants
      WHERE table_name IN (${SETS}, ${VERSIONS})
        AND grantee IN ('awcms_app', 'awcms_worker', 'PUBLIC')
      GROUP BY table_name, grantee
      ORDER BY table_name`) as typeof shipped;

    for (const what of WRITES) {
      await getAdminSql().unsafe(`GRANT ${what} TO awcms_app`);
    }
    await allowRunWrites();
  });

  afterAll(async () => {
    for (const what of WRITES) {
      await getAdminSql().unsafe(`REVOKE ${what} FROM awcms_app`);
    }
    await forbidRunWrites();
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'rule-a', 'Rule A'), (${TENANT_B}, 'rule-b', 'Rule B')
    `;
    author = await seedLogin(TENANT_A);
    publisher = await seedLogin(TENANT_A);
  });

  async function createSet(code = "sample-levy"): Promise<string> {
    return asActor(TENANT_A, author.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_sets (tenant_id, code, selection_basis)
        VALUES (${TENANT_A}, ${code}, 'due_date') RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
  }

  async function draft(setId: string, actor = author): Promise<string> {
    return asActor(TENANT_A, actor.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_versions
          (tenant_id, rule_set_id, calculation_kind, parameters,
           result_rounding_mode, result_rounding_unit, effective_from, citation)
        VALUES (${TENANT_A}, ${setId}, 'fixed', ${{ amount: "5" }}::jsonb,
                'down', 1, '2099-01-01', 'Invented clause 1')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
  }

  const change = (actor: string | null, id: string, set: string) =>
    asActor(TENANT_A, actor, (tx) =>
      tx.unsafe(`UPDATE ${VERSIONS} SET ${set} WHERE id = '${id}' RETURNING id`)
    );

  async function read(id: string): Promise<Record<string, unknown>> {
    const rows = (await getAdminSql()`
      SELECT version, revision, status, created_by, updated_by, published_by
      FROM awcms_hr_pay_rule_versions WHERE id = ${id}
    `) as Record<string, unknown>[];

    return rows[0]!;
  }

  test("as shipped the runtime role only reads, the worker has nothing", async () => {
    expect(shipped).toEqual([
      { table: SETS, grantee: "awcms_app", may: "SELECT" },
      { table: VERSIONS, grantee: "awcms_app", may: "SELECT" }
    ]);

    for (const table of [SETS, VERSIONS]) {
      await assertRejected(
        getWorkerRoleSql().unsafe(`SELECT count(*) FROM ${table}`),
        /permission denied/
      );
    }
  });

  test("the database numbers and stamps a draft; only its author edits it", async () => {
    const set = await createSet();
    const id = await draft(set);
    const second = await draft(set);

    await change(author.userId, id, "citation = 'Invented clause 2'");
    expect(await read(id)).toMatchObject({
      version: 1,
      revision: 2,
      status: "draft",
      created_by: author.userId,
      updated_by: author.userId
    });
    expect((await read(second)).version).toBe(2);

    await assertRejected(
      change(publisher.userId, id, "citation = 'Invented clause 3'"),
      /only its author/
    );
    await assertRejected(
      change(author.userId, id, "revision = 1"),
      /changes its terms only/
    );
    await assertRejected(
      change(null, id, "citation = 'Invented clause 3'"),
      /named as the actor/
    );
  });

  test("a second person publishes, and nobody changes it afterwards", async () => {
    const id = await draft(await createSet());

    await assertRejected(
      change(author.userId, id, "status = 'published'"),
      /cannot publish it/
    );
    await shareAPrincipal(author, publisher);
    await assertRejected(
      change(publisher.userId, id, "status = 'published'"),
      /cannot publish it/
    );

    const other = await seedLogin(TENANT_A);
    await assertRejected(
      change(
        other.userId,
        id,
        "status = 'published', citation = 'Changed on the way'"
      ),
      /changes no other column/
    );
    await change(other.userId, id, "status = 'published'");
    expect(await read(id)).toMatchObject({
      status: "published",
      published_by: other.userId
    });

    // The owner of the tables is held by the same trigger.
    const asOwner = (statement: string) =>
      withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
        await tx.unsafe(`${statement} WHERE id = '${id}'`);
      });

    for (const set of [
      "citation = 'Invented clause 9'",
      "effective_to = '2099-02-01'",
      "status = 'draft'"
    ]) {
      await assertRejected(change(author.userId, id, set), /immutable/);
      await assertRejected(
        asOwner(`UPDATE ${VERSIONS} SET ${set}`),
        /immutable/
      );
    }
    await assertRejected(asOwner(`DELETE FROM ${VERSIONS}`), /never deleted/);
  });

  test("the last editor does not publish, also when the logins were split since", async () => {
    const id = await draft(await createSet());
    // Joined by a profile: a principal is linked once and cannot be split.
    const second = await seedLogin(TENANT_A, author.profileId);
    await change(second.userId, id, "citation = 'Invented clause 2'");
    const own = await seedProfile(TENANT_A);
    await getAdminSql()`
      UPDATE awcms_identities SET profile_id = ${own}
      WHERE id = ${second.identityId}
    `;

    await assertRejected(
      change(second.userId, id, "status = 'published'"),
      /cannot publish it/
    );
    await change(publisher.userId, id, "status = 'published'");
  });

  test.each([
    "result_rounding_unit = 'NaN'",
    "result_rounding_unit = 1000000000000",
    "result_rounding_unit = 0",
    "base_rounding_mode = 'down', base_rounding_unit = 'NaN'",
    "base_rounding_mode = 'down', base_rounding_unit = 1000000000000",
    "effective_from = 'infinity'",
    "effective_from = '-infinity'",
    "effective_to = 'infinity'"
  ])("a draft cannot hold %s", async (set) => {
    const id = await draft(await createSet());

    await assertRejected(change(author.userId, id, set), /violates check/);
  });

  async function published(setId: string): Promise<string> {
    const id = await draft(setId);
    await change(publisher.userId, id, "status = 'published'");

    return id;
  }

  async function digestOf(id: string): Promise<string | null> {
    const rows = (await getAdminSql()`
      SELECT content_digest FROM awcms_hr_pay_rule_versions WHERE id = ${id}
    `) as { content_digest: string | null }[];

    return rows[0]!.content_digest;
  }

  /** A draft run of an invented period with one employee, prepared by the author. */
  async function openRun(): Promise<{
    period: string;
    run: string;
    employee: string;
  }> {
    const period = await createPeriod(TENANT_A, author.userId, "2099-01");
    const run = await createRun(TENANT_A, author.userId, period);

    return { period, run, employee: await seedEmployment(TENANT_A) };
  }

  const lineVersions = async (run: string): Promise<(string | null)[]> =>
    (
      (await getAdminSql()`
        SELECT rule_version_id FROM awcms_hr_payroll_run_lines
        WHERE run_id = ${run} ORDER BY created_at
      `) as { rule_version_id: string | null }[]
    ).map((row) => row.rule_version_id);

  test("the database writes the digest at publication, and nobody else does", async () => {
    const id = await draft(await createSet());
    const invented = "0".repeat(64);
    expect(await digestOf(id)).toBeNull();

    await assertRejected(
      change(author.userId, id, `content_digest = '${invented}'`),
      /violates check/
    );
    await assertRejected(
      change(
        publisher.userId,
        id,
        `status = 'published', content_digest = '${invented}'`
      ),
      /changes no other column/
    );
    await change(publisher.userId, id, "status = 'published'");
    expect(await digestOf(id)).toMatch(/^[0-9a-f]{64}$/);
    expect(await digestOf(id)).not.toBe(invented);
  });

  test("a line keeps the published version it used, whatever is published later", async () => {
    const set = await createSet();
    const used = await published(set);
    const { run, employee } = await openRun();
    await addLine(TENANT_A, author.userId, run, employee, {
      ruleVersionId: used
    });

    await published(set);
    expect(await lineVersions(run)).toEqual([used]);

    await assertRejected(
      withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
        await tx`
          UPDATE awcms_hr_payroll_run_lines SET rule_version_id = NULL
          WHERE run_id = ${run}
        `;
      }),
      /never edited/
    );

    await assertRejected(
      addLine(TENANT_A, author.userId, run, employee, {
        element: "levy",
        ruleVersionId: await draft(set)
      }),
      /not a published pay rule version/
    );
  });

  test("a line cannot name a version of another tenant", async () => {
    const theirs = await seedLogin(TENANT_B);
    const second = await seedLogin(TENANT_B);
    const foreign = await asActor(TENANT_B, theirs.userId, async (tx) => {
      const sets = (await tx`
        INSERT INTO awcms_hr_pay_rule_sets (tenant_id, code, selection_basis)
        VALUES (${TENANT_B}, 'sample-levy', 'due_date') RETURNING id
      `) as { id: string }[];
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_versions
          (tenant_id, rule_set_id, calculation_kind, parameters,
           result_rounding_mode, result_rounding_unit, effective_from, citation)
        VALUES (${TENANT_B}, ${sets[0]!.id}, 'fixed',
                ${{ amount: "5" }}::jsonb, 'down', 1, '2099-01-01',
                'Invented clause 1')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
    await asActor(
      TENANT_B,
      second.userId,
      async (tx) =>
        await tx`UPDATE awcms_hr_pay_rule_versions SET status = 'published' WHERE id = ${foreign}`
    );
    const { run, employee } = await openRun();

    await assertRejected(
      addLine(TENANT_A, author.userId, run, employee, {
        ruleVersionId: foreign
      }),
      /not a published pay rule version/
    );
  });

  test("a line cannot name a version whose terms left the digest behind", async () => {
    const id = await published(await createSet());
    const { run, employee } = await openRun();
    await rewriteTerms(id);

    await assertRejected(
      addLine(TENANT_A, author.userId, run, employee, { ruleVersionId: id }),
      /do not match its digest/
    );
  });

  test("a line cannot name a published version that has no digest", async () => {
    const id = await draft(await createSet());
    const { run, employee } = await openRun();
    const check = `${VERSIONS}_content_digest_check`;
    const seal = `TRIGGER ${VERSIONS}_seal`;
    const [{ definition }] = (await getAdminSql()`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = ${check}
    `) as [{ definition: string }];

    // As if published before `sql/1350`: no seal and no constraint yet.
    await getAdminSql().unsafe(
      `ALTER TABLE ${VERSIONS} DROP CONSTRAINT ${check}`
    );
    try {
      await getAdminSql().unsafe(`ALTER TABLE ${VERSIONS} DISABLE ${seal}`);
      await change(publisher.userId, id, "status = 'published'");
    } finally {
      await getAdminSql().unsafe(`ALTER TABLE ${VERSIONS} ENABLE ${seal}`);
      // The definition ends in NOT VALID, so the row above may stay.
      await getAdminSql().unsafe(
        `ALTER TABLE ${VERSIONS} ADD CONSTRAINT ${check} ${definition}`
      );
    }
    expect(await digestOf(id)).toBeNull();

    await assertRejected(
      addLine(TENANT_A, author.userId, run, employee, { ruleVersionId: id }),
      /do not match its digest/
    );
  });

  /** A paid run of one line that names `used`, and a draft reversal of it. */
  async function reversalOfPaidLine(used: string) {
    const { period, run, employee } = await openRun();
    const line = await addLine(TENANT_A, author.userId, run, employee, {
      ruleVersionId: used
    });
    const payer = await seedLogin(TENANT_A);
    await move(TENANT_A, author.userId, run, CALCULATE);
    await move(TENANT_A, publisher.userId, run, approve(1));
    await move(TENANT_A, publisher.userId, run, finalize(1));
    await move(TENANT_A, payer.userId, run, PAY);

    const asker = await seedLogin(TENANT_A);
    const reversal = await asActor(TENANT_A, asker.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_payroll_runs
          (tenant_id, period_id, kind, currency_code, reverses_run_id)
        VALUES (${TENANT_A}, ${period}, 'reversal', 'XTS', ${run})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
    const negate = (ruleVersionId: string | null) =>
      asActor(
        TENANT_A,
        author.userId,
        async (tx) =>
          await tx`
            INSERT INTO awcms_hr_payroll_run_lines
              (tenant_id, run_id, employment_id, element_kind, element_code,
               amount, basis, reverses_line_id, rule_version_id)
            VALUES (${TENANT_A}, ${reversal}, ${employee}, 'earning', 'base_pay',
                    -1000, 'fixed', ${line}, ${ruleVersionId})
          `
      );
    const claim = (ruleVersionId: string | null) =>
      asActor(
        TENANT_A,
        author.userId,
        async (tx) =>
          await tx`
            INSERT INTO awcms_hr_payroll_run_lines
              (tenant_id, run_id, employment_id, element_kind, element_code,
               amount, basis, rule_version_id)
            VALUES (${TENANT_A}, ${reversal}, ${employee}, 'recovery',
                    'overpayment', -1000, 'original_net', ${ruleVersionId})
          `
      );

    return { reversal, negate, claim };
  }

  /** Rewrites a published version the way only a privileged role can. */
  async function rewriteTerms(id: string): Promise<void> {
    const triggers = (state: "ENABLE" | "DISABLE") =>
      getAdminSql().unsafe(`ALTER TABLE ${VERSIONS} ${state} TRIGGER USER`);

    await triggers("DISABLE");
    try {
      await getAdminSql()`
        UPDATE awcms_hr_pay_rule_versions
        SET parameters = ${{ amount: "6" }}::jsonb WHERE id = ${id}
      `;
    } finally {
      await triggers("ENABLE");
    }
  }

  test("a reversal repeats the rule version, and a claim names none", async () => {
    const used = await published(await createSet());
    const { reversal, negate, claim } = await reversalOfPaidLine(used);

    await assertRejected(negate(null), /repeats the rule version/);
    await assertRejected(claim(used), /a claim names none/);
    await negate(used);
    await claim(null);
    expect(await lineVersions(reversal)).toEqual([used, null]);
  });

  test("a reversal is written although the terms left the digest behind", async () => {
    const used = await published(await createSet());
    const { reversal, negate } = await reversalOfPaidLine(used);
    await rewriteTerms(used);

    await negate(used);
    expect(await lineVersions(reversal)).toEqual([used]);
  });

  test("the totals of a calculated run cover the rule version of a line", async () => {
    const used = await published(await createSet());
    const { run, employee } = await openRun();
    await addLine(TENANT_A, author.userId, run, employee, {
      ruleVersionId: used
    });
    await move(TENANT_A, author.userId, run, CALCULATE);

    const lines = "awcms_hr_payroll_run_lines";
    const triggers = (state: "ENABLE" | "DISABLE") =>
      getAdminSql().unsafe(`ALTER TABLE ${lines} ${state} TRIGGER USER`);
    await triggers("DISABLE");
    try {
      await getAdminSql()`
        UPDATE awcms_hr_payroll_run_lines SET rule_version_id = NULL
        WHERE run_id = ${run}
      `;
    } finally {
      await triggers("ENABLE");
    }

    await assertRejected(
      move(TENANT_A, publisher.userId, run, approve(1)),
      /changed after the calculation/
    );
  });

  test("a set is never changed, and another tenant sees none of it", async () => {
    const set = await createSet();
    await draft(set);

    await assertRejected(
      asActor(
        TENANT_A,
        author.userId,
        (tx) =>
          tx`UPDATE awcms_hr_pay_rule_sets SET selection_basis = 'work_period' WHERE id = ${set}`
      ),
      /never changed/
    );

    const seen = await asActor(TENANT_B, null, async (tx) => ({
      sets: await tx`SELECT id FROM awcms_hr_pay_rule_sets`,
      versions: await tx`SELECT id FROM awcms_hr_pay_rule_versions`
    }));
    expect([seen.sets.length, seen.versions.length]).toEqual([0, 0]);
  });
});
