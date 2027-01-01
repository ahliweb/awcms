/**
 * Pay rule sets and versions against a real PostgreSQL, as the least-privilege
 * runtime role with FORCE RLS (Issue #958; docs/awcms/hr-payroll.md section 7.3).
 *
 * The tests write the SQL a handler writes, with the rights the migrations grant to
 * the rule tables. Only the runs are written with rights of a later issue. Every
 * person, number and citation is invented. Gated on `DATABASE_URL`.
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
import { decideRetirement } from "../../src/modules/hr-payroll/application/hr-payroll-pay-calculation-store";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const TENANT_A = "a9580000-0000-4000-8000-00000000001a";
const TENANT_B = "a9580000-0000-4000-8000-00000000001b";

const SETS = "awcms_hr_pay_rule_sets";
const VERSIONS = "awcms_hr_pay_rule_versions";
const PUBLICATIONS = "awcms_hr_payroll_rule_publications";
const DECISIONS = "awcms_hr_payroll_rule_run_decisions";
const TABLES = [SETS, VERSIONS, PUBLICATIONS, DECISIONS];

type RunDecision = { run_id: string; decision: string; reason: string };

const leave = (run: string): RunDecision => ({
  run_id: run,
  decision: "no_correction",
  reason: "The invented clause changes nothing here"
});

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
      WHERE table_name IN (${SETS}, ${VERSIONS}, ${PUBLICATIONS}, ${DECISIONS})
        AND grantee IN ('awcms_app', 'awcms_worker', 'PUBLIC')
      GROUP BY table_name, grantee
      ORDER BY table_name`) as typeof shipped;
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
      VALUES (${TENANT_A}, 'rule-a', 'Rule A'), (${TENANT_B}, 'rule-b', 'Rule B')
    `;
    author = await seedLogin(TENANT_A);
    publisher = await seedLogin(TENANT_A);
  });

  async function createSet(
    code = "sample-levy",
    basis = "due_date"
  ): Promise<string> {
    return asActor(TENANT_A, author.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_sets
          (tenant_id, code, selection_basis, element_kind, element_code,
           counts_in_gross, counts_in_taxable)
        VALUES (${TENANT_A}, ${code}, ${basis}, 'earning', 'sample-allowance',
                true, true)
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
  }

  async function draft(
    setId: string,
    actor = author,
    from = "2099-01-01",
    to: string | null = null
  ): Promise<string> {
    return asActor(TENANT_A, actor.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_versions
          (tenant_id, rule_set_id, calculation_kind, parameters,
           result_rounding_mode, result_rounding_unit, effective_from,
           effective_to, citation)
        VALUES (${TENANT_A}, ${setId}, 'fixed', ${{ amount: "5" }}::jsonb,
                'down', 1, ${from}::date, ${to}::date, 'Invented clause 1')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
  }

  const change = (actor: string | null, id: string, set: string) =>
    asActor(TENANT_A, actor, (tx) =>
      tx.unsafe(`UPDATE ${VERSIONS} SET ${set} WHERE id = '${id}' RETURNING id`)
    );

  /** What a handler writes to publish: the revision it read and the decisions. */
  async function publish(
    actor: string | null,
    id: string,
    decisions: unknown = [],
    options: { tenant?: string; revision?: number } = {}
  ): Promise<unknown> {
    const tenant = options.tenant ?? TENANT_A;
    const revision = options.revision ?? ((await read(id)).revision as number);

    return asActor(
      tenant,
      actor,
      async (tx) =>
        await tx`
          INSERT INTO awcms_hr_payroll_rule_publications
            (tenant_id, rule_version_id, draft_revision, run_decisions)
          VALUES (${tenant}, ${id}, ${revision}, ${decisions}::jsonb)
        `
    );
  }

  async function read(id: string): Promise<Record<string, unknown>> {
    const rows = (await getAdminSql()`
      SELECT version, revision, status, created_by, updated_by, published_by
      FROM awcms_hr_pay_rule_versions WHERE id = ${id}
    `) as Record<string, unknown>[];

    return rows[0]!;
  }

  /** The owner of the tables: no missing privilege stops it, only a trigger. */
  const asOwner = (statement: string) =>
    withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
      await tx.unsafe(statement);
    });

  /**
   * SQL of its own that a session of the runtime role sends: a statement that runs
   * inside a trigger of a temporary table, so at the depth of a publication.
   */
  const fromAnotherTrigger = (actor: string, statement: string) =>
    asActor(TENANT_A, actor, async (tx) => {
      for (const step of [
        "CREATE TEMP TABLE lever (pulled boolean) ON COMMIT DROP",
        `CREATE OR REPLACE FUNCTION pg_temp.pull() RETURNS trigger
           LANGUAGE plpgsql AS $pull$ BEGIN ${statement}; RETURN NEW; END $pull$`,
        `CREATE TRIGGER lever_pull AFTER INSERT ON lever
           FOR EACH ROW EXECUTE FUNCTION pg_temp.pull()`,
        "INSERT INTO lever VALUES (true)"
      ]) {
        await tx.unsafe(step);
      }
    });

  test("as shipped the runtime role inserts, edits a version and deletes nothing; the worker has nothing", async () => {
    expect(shipped).toEqual([
      { table: SETS, grantee: "awcms_app", may: "INSERT,SELECT" },
      { table: VERSIONS, grantee: "awcms_app", may: "INSERT,SELECT,UPDATE" },
      { table: PUBLICATIONS, grantee: "awcms_app", may: "INSERT,SELECT" },
      { table: DECISIONS, grantee: "awcms_app", may: "INSERT,SELECT" }
    ]);

    for (const table of TABLES) {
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

    await assertRejected(publish(author.userId, id), /cannot publish it/);
    await shareAPrincipal(author, publisher);
    await assertRejected(publish(publisher.userId, id), /cannot publish it/);
    await assertRejected(publish(null, id), /no actor is set/);
    expect((await read(id)).status).toBe("draft");

    const other = await seedLogin(TENANT_A);
    await publish(other.userId, id);
    expect(await read(id)).toMatchObject({
      status: "published",
      published_by: other.userId
    });

    // The owner of the tables is held by the same trigger.
    for (const set of [
      "citation = 'Invented clause 9'",
      "effective_to = '2099-02-01'",
      "status = 'draft'"
    ]) {
      await assertRejected(change(author.userId, id, set), /immutable/);
      await assertRejected(
        asOwner(`UPDATE ${VERSIONS} SET ${set} WHERE id = '${id}'`),
        /immutable/
      );
    }
    await assertRejected(
      asOwner(`DELETE FROM ${VERSIONS} WHERE id = '${id}'`),
      /never deleted/
    );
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

    await assertRejected(publish(second.userId, id), /cannot publish it/);
    await publish(publisher.userId, id);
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
    await publish(publisher.userId, id);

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
    await publish(publisher.userId, id);
    expect(await digestOf(id)).toMatch(/^[0-9a-f]{64}$/);
    expect(await digestOf(id)).not.toBe(invented);
  });

  test("a line keeps the published version it used, whatever is published later", async () => {
    const set = await createSet();
    const used = await published(set);
    const { run, employee } = await openRun();
    await addLine(TENANT_A, author.userId, run, employee, {
      element: "sample-allowance",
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
        INSERT INTO awcms_hr_pay_rule_sets
          (tenant_id, code, selection_basis, element_kind, element_code,
           counts_in_gross, counts_in_taxable)
        VALUES (${TENANT_B}, 'sample-levy', 'due_date', 'earning',
                'sample-allowance', true, true)
        RETURNING id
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
    await publish(second.userId, foreign, [], { tenant: TENANT_B });
    const { run, employee } = await openRun();

    await assertRejected(
      addLine(TENANT_A, author.userId, run, employee, {
        element: "sample-allowance",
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
      addLine(TENANT_A, author.userId, run, employee, {
        element: "sample-allowance",
        ruleVersionId: id
      }),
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
      await publish(publisher.userId, id);
    } finally {
      await getAdminSql().unsafe(`ALTER TABLE ${VERSIONS} ENABLE ${seal}`);
      // The definition ends in NOT VALID, so the row above may stay.
      await getAdminSql().unsafe(
        `ALTER TABLE ${VERSIONS} ADD CONSTRAINT ${check} ${definition}`
      );
    }
    expect(await digestOf(id)).toBeNull();

    await assertRejected(
      addLine(TENANT_A, author.userId, run, employee, {
        element: "sample-allowance",
        ruleVersionId: id
      }),
      /do not match its digest/
    );
  });

  test("a new set declares an element of the accepted form", async () => {
    const insert = (kind: string | null, code: string | null) =>
      asActor(
        TENANT_A,
        author.userId,
        async (tx) =>
          await tx`
            INSERT INTO awcms_hr_pay_rule_sets
              (tenant_id, code, selection_basis, element_kind, element_code,
               counts_in_gross, counts_in_taxable)
            VALUES (${TENANT_A}, 'sample-typed', 'due_date', ${kind}, ${code},
                    ${kind === "earning" ? true : null}::boolean,
                    ${kind === "earning" ? true : null}::boolean)
          `
      );

    for (const [kind, code] of [
      [null, null],
      ["earning", null],
      [null, "base_pay"],
      ["deduction", "base_pay"],
      ["recovery", "sample-share"],
      ["earning", "Base pay"],
      ["earning", "base_pay"]
    ] as const) {
      await assertRejected(insert(kind, code), /violates check/);
    }
    await insert("employer_contribution", "sample-share");
  });

  const otherSet = (
    kind: string,
    ruleBase: string | null,
    flags: [boolean | null, boolean | null] = [null, null]
  ) =>
    asActor(TENANT_A, author.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_sets
          (tenant_id, code, selection_basis, element_kind, element_code,
           counts_in_gross, counts_in_taxable, rule_base)
        VALUES (${TENANT_A}, ${`other-${crypto.randomUUID().slice(0, 8)}`},
                'due_date', ${kind}, 'sample-share', ${flags[0]}::boolean,
                ${flags[1]}::boolean, ${ruleBase})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });

  const percent = (setId: string) =>
    asActor(
      TENANT_A,
      author.userId,
      async (tx) =>
        await tx`
          INSERT INTO awcms_hr_pay_rule_versions
            (tenant_id, rule_set_id, calculation_kind, parameters,
             result_rounding_mode, result_rounding_unit, effective_from, citation)
          VALUES (${TENANT_A}, ${setId}, 'percent', ${{ rate: "0.5" }}::jsonb,
                  'down', 1, '2099-01-01', 'Invented clause 1')
        `
    );

  test("an earning states both flags and no base, another set no flag", async () => {
    for (const [kind, ruleBase, flags] of [
      ["earning", null, [null, null]],
      ["earning", null, [true, null]],
      ["earning", "gross", [true, true]],
      ["withholding", null, [false, false]],
      ["withholding", "net", [null, null]]
    ] as const) {
      await assertRejected(
        otherSet(kind, ruleBase, [...flags]),
        /violates check/
      );
    }
    await otherSet("deduction", "taxable");
  });

  test("a set without a base takes fixed rules only", async () => {
    const without = await otherSet("withholding", null);

    await draft(without);
    await assertRejected(percent(without), /names no base/);
    await percent(await otherSet("withholding", "gross"));
  });

  const propose = (setId: string, who = author, from = "2099-01-01") =>
    asActor(TENANT_A, who.userId, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_hr_pay_rule_set_retirements
          (tenant_id, rule_set_id, retired_from, reason_code)
        VALUES (${TENANT_A}, ${setId}, ${from}::date, 'replaced')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });

  const decide = (id: string, who: Login, status: string) =>
    asActor(
      TENANT_A,
      who.userId,
      async (tx) =>
        await tx`
          UPDATE awcms_hr_pay_rule_set_retirements SET status = ${status}
          WHERE id = ${id}
        `
    );

  const setKind = (userId: string, kind: "user" | "delegated") =>
    getAdminSql()`
      UPDATE awcms_tenant_users SET principal_kind = ${kind}
      WHERE id = ${userId}`;

  test("a retirement takes two people and never changes once confirmed", async () => {
    const set = await createSet();
    const id = await propose(set);
    const again = await seedLogin(TENANT_A, author.profileId);

    await assertRejected(propose(set, publisher), /duplicate key/);
    for (const same of [author, again]) {
      await assertRejected(decide(id, same, "confirmed"), /cannot confirm it/);
    }
    await setKind(publisher.userId, "delegated");
    await assertRejected(
      decide(id, publisher, "confirmed"),
      /support session cannot confirm/
    );
    await setKind(publisher.userId, "user");
    await decide(id, publisher, "confirmed");

    for (const status of ["withdrawn", "proposed"]) {
      await assertRejected(
        decide(id, publisher, status),
        /only a proposal is confirmed or withdrawn/
      );
    }
    await assertRejected(
      asActor(
        TENANT_A,
        author.userId,
        async (tx) => await tx`DELETE FROM awcms_hr_pay_rule_set_retirements`
      ),
      /permission denied/
    );
    const seen = await asActor(
      TENANT_B,
      null,
      async (tx) => await tx`SELECT id FROM awcms_hr_pay_rule_set_retirements`
    );
    expect(seen).toHaveLength(0);
  });

  test("two proposals of one set at once leave one", async () => {
    const set = await createSet();
    const both = await Promise.allSettled([
      propose(set, author),
      propose(set, publisher)
    ]);

    expect(both.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected"
    ]);
  });

  test("one person's proposals are limited in a window, and another can still propose", async () => {
    const set = await createSet();
    const again = await seedLogin(TENANT_A, author.profileId);

    for (let n = 0; n < 5; n += 1) {
      await decide(await propose(set), author, "withdrawn");
    }
    for (const same of [author, again]) {
      await assertRejected(propose(set, same), /at most 5 times in 24 hours/);
    }
    await decide(await propose(set, publisher), publisher, "withdrawn");

    // Out of the window they count no more. Only a replica writes the stamp.
    await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE awcms_hr_pay_rule_set_retirements
        SET requested_at = requested_at - interval '25 hours'`;
    });
    await propose(set);
  });

  test("a set that a finalized run used is retired from a later date only, and then takes no terms", async () => {
    const set = await createSet();
    const used = await published(set);
    const open = await draft(set);
    const { run, employee } = await openRun();

    await addLine(TENANT_A, author.userId, run, employee, {
      element: "sample-allowance",
      ruleVersionId: used
    });
    await move(TENANT_A, author.userId, run, CALCULATE);
    await move(TENANT_A, publisher.userId, run, approve(1));
    await move(TENANT_A, publisher.userId, run, finalize(1));

    const confirm = (id: string) =>
      withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        decideRetirement(
          tx,
          TENANT_A,
          { actorTenantUserId: publisher.userId, correlationId: "corr-960" },
          set,
          id,
          "confirmed"
        )
      );
    const inside = await propose(set);

    expect(await confirm(inside)).toEqual({ outcome: "used_by_finalized_run" });
    await decide(inside, author, "withdrawn");
    expect(
      await confirm(await propose(set, author, "2099-06-01"))
    ).toMatchObject({ outcome: "ok", retirement: { status: "confirmed" } });

    await assertRejected(draft(set), /the set is retired/);
    await assertRejected(
      change(author.userId, open, "citation = 'Invented clause 2'"),
      /the set is retired/
    );
    // With the decision on the run that the draft would affect, so that the
    // publication reaches the version: without it, it is refused before that.
    await assertRejected(
      publish(publisher.userId, open, [leave(run)]),
      /the set is retired/
    );
  });

  test("the calculation settings are stamped, never deleted and not set by support", async () => {
    const put = (unit: string) =>
      asActor(
        TENANT_A,
        author.userId,
        async (tx) =>
          await tx`
            INSERT INTO awcms_hr_pay_calculation_settings
              (tenant_id, base_pay_counts_in_gross, base_pay_counts_in_taxable,
               proration_rounding_unit)
            VALUES (${TENANT_A}, true, false, ${unit}::numeric)
            ON CONFLICT (tenant_id) DO UPDATE
              SET proration_rounding_unit = EXCLUDED.proration_rounding_unit
            RETURNING updated_by
          `
      );

    for (const unit of ["0", "-1", "NaN"]) {
      await assertRejected(put(unit), /violates check/);
    }
    expect([...(await put("1"))]).toEqual([{ updated_by: author.userId }]);
    await assertRejected(
      asOwner("DELETE FROM awcms_hr_pay_calculation_settings"),
      /never deleted/
    );
    await setKind(author.userId, "delegated");
    await assertRejected(put("2"), /support session cannot set them/);
  });

  test("a line of a rule carries the element its set declares", async () => {
    const used = await published(await createSet());
    const { run, employee } = await openRun();

    for (const line of [
      { element: "levy" },
      { kind: "withholding", element: "sample-allowance" }
    ]) {
      await assertRejected(
        addLine(TENANT_A, author.userId, run, employee, {
          ...line,
          ruleVersionId: used
        }),
        /the element its set declares/
      );
    }
    await addLine(TENANT_A, author.userId, run, employee, {
      element: "sample-allowance",
      ruleVersionId: used
    });
    expect(await lineVersions(run)).toEqual([used]);
  });

  test("a set from before sql/1490 has no element, and its lines are not held to one", async () => {
    const check = `${SETS}_element_check`;
    const [{ definition }] = (await getAdminSql()`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = ${check}
    `) as [{ definition: string }];
    let set = "";

    await getAdminSql().unsafe(`ALTER TABLE ${SETS} DROP CONSTRAINT ${check}`);
    try {
      set = await asActor(TENANT_A, author.userId, async (tx) => {
        const rows = (await tx`
          INSERT INTO awcms_hr_pay_rule_sets (tenant_id, code, selection_basis)
          VALUES (${TENANT_A}, 'sample-legacy', 'due_date') RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      });
    } finally {
      // The definition ends in NOT VALID, so the row above may stay.
      await getAdminSql().unsafe(
        `ALTER TABLE ${SETS} ADD CONSTRAINT ${check} ${definition}`
      );
    }
    const used = await published(set);
    const { run, employee } = await openRun();
    await addLine(TENANT_A, author.userId, run, employee, {
      element: "levy",
      ruleVersionId: used
    });
    expect(await lineVersions(run)).toEqual([used]);
  });

  /** A paid run of one line that names `used`, and a draft reversal of it. */
  async function reversalOfPaidLine(used: string) {
    const { period, run, employee } = await openRun();
    const line = await addLine(TENANT_A, author.userId, run, employee, {
      element: "sample-allowance",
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
            VALUES (${TENANT_A}, ${reversal}, ${employee}, 'earning', 'sample-allowance',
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
      element: "sample-allowance",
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
      /permission denied/
    );

    for (const statement of [
      `UPDATE ${SETS} SET selection_basis = 'work_period'`,
      `UPDATE ${SETS} SET element_kind = 'withholding'`,
      `UPDATE ${SETS} SET element_code = 'sample-other'`,
      `DELETE FROM ${SETS}`
    ]) {
      await assertRejected(asOwner(statement), /never changed/);
    }

    const seen = await asActor(TENANT_B, null, async (tx) => ({
      sets: await tx`SELECT id FROM awcms_hr_pay_rule_sets`,
      versions: await tx`SELECT id FROM awcms_hr_pay_rule_versions`
    }));
    expect([seen.sets.length, seen.versions.length]).toEqual([0, 0]);
  });

  describe("a publication and the finalized runs it affects", () => {
    /** A run of one line for an invented month, prepared and approved by two people. */
    async function runOf(
      month: string,
      to: "draft" | "approved" | "finalized" = "finalized",
      payDate?: string
    ): Promise<string> {
      const period = await createPeriod(
        TENANT_A,
        author.userId,
        month,
        payDate
      );
      const run = await createRun(TENANT_A, author.userId, period);
      await addLine(
        TENANT_A,
        author.userId,
        run,
        await seedEmployment(TENANT_A)
      );
      if (to === "draft") return run;
      await move(TENANT_A, author.userId, run, CALCULATE);
      await move(TENANT_A, publisher.userId, run, approve(1));
      if (to === "finalized") {
        await move(TENANT_A, publisher.userId, run, finalize(1));
      }

      return run;
    }

    /** Reverses a finalized run that was not paid, so there is nothing to claim. */
    async function reverse(run: string): Promise<string> {
      const asker = await seedLogin(TENANT_A);
      const reversal = await asActor(TENANT_A, asker.userId, async (tx) => {
        const rows = (await tx`
          INSERT INTO awcms_hr_payroll_runs
            (tenant_id, period_id, kind, currency_code, reverses_run_id)
          SELECT tenant_id, period_id, 'reversal', currency_code, id
          FROM awcms_hr_payroll_runs WHERE id = ${run}
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      });
      await asActor(
        TENANT_A,
        author.userId,
        async (tx) =>
          await tx`
            INSERT INTO awcms_hr_payroll_run_lines
              (tenant_id, run_id, employment_id, element_kind, element_code,
               amount, basis, reverses_line_id)
            SELECT tenant_id, ${reversal}::uuid, employment_id, element_kind,
                   element_code, -amount, basis, id
            FROM awcms_hr_payroll_run_lines WHERE run_id = ${run}
          `
      );
      await move(TENANT_A, author.userId, reversal, CALCULATE);
      await move(TENANT_A, publisher.userId, reversal, approve(1));
      await move(TENANT_A, publisher.userId, reversal, finalize(1));

      return reversal;
    }

    const recorded = async (id: string) =>
      (await getAdminSql()`
        SELECT run_id, correction_decision, correction_reason, decided_by,
               decided_at IS NOT NULL AS dated
        FROM awcms_hr_payroll_rule_run_decisions
        WHERE rule_version_id = ${id} ORDER BY run_id
      `) as Record<string, unknown>[];

    const NOT_EXACT = /not exactly the runs/;

    test("exactly one decision per affected run, stamped by the database", async () => {
      const january = await runOf("2099-01");
      const february = await runOf("2099-02");
      const open = await runOf("2099-03", "approved");
      const id = await draft(await createSet());

      for (const decisions of [
        [],
        [leave(january)],
        [leave(january), leave(february), leave(open)],
        [leave(january), leave(open)]
      ]) {
        await assertRejected(
          publish(publisher.userId, id, decisions),
          NOT_EXACT
        );
      }
      await assertRejected(
        publish(publisher.userId, id, [
          leave(january),
          leave(january),
          leave(february)
        ]),
        /duplicate key/
      );
      // Nothing of a refused publication stays.
      expect(await recorded(id)).toEqual([]);
      expect((await read(id)).status).toBe("draft");

      await publish(publisher.userId, id, [
        leave(january),
        {
          run_id: february,
          decision: "correct_by_reversal",
          reason: "The invented clause was missed"
        }
      ]);
      expect((await read(id)).status).toBe("published");
      const rows = await recorded(id);

      expect(
        rows.map((row) => [
          row.run_id,
          row.correction_decision,
          row.decided_by,
          row.dated
        ])
      ).toEqual(
        [
          [january, "no_correction", publisher.userId, true],
          [february, "correct_by_reversal", publisher.userId, true]
        ].sort((one, other) => (String(one[0]) < String(other[0]) ? -1 : 1))
      );

      const [publication] = (await getAdminSql()`
        SELECT draft_revision, run_decisions
        FROM awcms_hr_payroll_rule_publications WHERE rule_version_id = ${id}
      `) as Record<string, unknown>[];
      expect(publication).toEqual({
        draft_revision: 1,
        run_decisions: null
      });
      // It records a decision and starts no reversal.
      const [{ status }] = (await getAdminSql()`
        SELECT status FROM awcms_hr_payroll_runs WHERE id = ${february}
      `) as [{ status: string }];
      expect(status).toBe("finalized");
    });

    test("the last day that counts depends on the selection basis, and an end of the version does not", async () => {
      // Periods of the fixtures end on day 28. January is paid in February.
      const january = await runOf("2099-01", "finalized", "2099-02-15");
      const february = await runOf("2099-02");
      const march = await runOf("2099-03");
      const affected = async (basis: string, from: string) =>
        (
          (await asActor(
            TENANT_A,
            null,
            async (tx) =>
              await tx`
                SELECT run_id FROM awcms_hr_payroll_rule_affected_runs(
                  ${TENANT_A}::uuid, ${basis}::text, ${from}::date)
              `
          )) as { run_id: string }[]
        )
          .map((row) => row.run_id)
          .sort();
      const all = [january, february, march].sort();
      const later = [february, march].sort();

      for (const [basis, from, expected] of [
        ["work_period", "2099-01-28", all],
        ["work_period", "2099-01-29", later],
        ["work_period", "2099-03-28", [march]],
        ["work_period", "2099-03-29", []],
        ["due_date", "2099-02-15", all],
        ["due_date", "2099-02-16", later],
        ["due_date", "2099-03-29", []],
        ["contribution_month", "2099-02-28", all],
        ["contribution_month", "2099-03-01", [march]],
        ["contribution_month", "2099-03-31", [march]],
        ["contribution_month", "2099-04-01", []]
      ] as const) {
        expect({ basis, from, runs: await affected(basis, from) }).toEqual({
          basis,
          from,
          runs: [...expected]
        });
      }

      // The version ends in February; March is left without a rule and counts.
      for (const [basis, runs] of [
        ["due_date", all],
        ["work_period", later]
      ] as const) {
        const id = await draft(
          await createSet(`levy-${basis}`, basis),
          author,
          "2099-02-01",
          "2099-02-16"
        );

        for (const other of [
          runs.filter((run) => run !== march),
          basis === "due_date" ? later : all
        ]) {
          await assertRejected(
            publish(publisher.userId, id, other.map(leave)),
            NOT_EXACT
          );
        }
        await publish(publisher.userId, id, runs.map(leave));
      }
    });

    test("a reversed run and its reversal are not affected, a paid run is", async () => {
      const reversed = await runOf("2099-01");
      const reversal = await reverse(reversed);
      const paid = await runOf("2099-02");
      const payer = await seedLogin(TENANT_A);
      await move(TENANT_A, payer.userId, paid, PAY);
      const id = await draft(await createSet());

      for (const extra of [reversed, reversal]) {
        await assertRejected(
          publish(publisher.userId, id, [leave(paid), leave(extra)]),
          NOT_EXACT
        );
      }
      await publish(publisher.userId, id, [leave(paid)]);
    });

    test("a run of another tenant cannot be decided on", async () => {
      const theirs = await seedLogin(TENANT_B);
      const period = await createPeriod(TENANT_B, theirs.userId, "2099-01");
      const foreign = await createRun(TENANT_B, theirs.userId, period);
      const id = await draft(await createSet());

      await assertRejected(
        publish(publisher.userId, id, [leave(foreign)]),
        /run_decisions_run_fkey/
      );
      await publish(publisher.userId, id);

      const seen = await asActor(TENANT_B, null, async (tx) => ({
        publications:
          await tx`SELECT id FROM awcms_hr_payroll_rule_publications`,
        decisions: await tx`SELECT id FROM awcms_hr_payroll_rule_run_decisions`
      }));
      expect([seen.publications.length, seen.decisions.length]).toEqual([0, 0]);
    });

    test("a run that is being finalized is waited for, and then has to be decided on", async () => {
      const run = await runOf("2099-01", "approved");
      const id = await draft(await createSet());
      let publication: Promise<unknown> = Promise.resolve();

      await asActor(TENANT_A, publisher.userId, async (tx) => {
        await tx.unsafe(
          `UPDATE awcms_hr_payroll_runs SET ${finalize(1)} WHERE id = '${run}'`
        );
        publication = publish(publisher.userId, id);
        // Handled below; without this a refusal would count as unhandled.
        publication.catch(() => {});

        for (let attempt = 0; attempt < 200; attempt += 1) {
          const [{ waiting }] = (await getAdminSql()`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
          `) as [{ waiting: number }];

          if (waiting > 0) return;
          await Bun.sleep(25);
        }

        throw new Error("the publication did not wait for the finalization");
      });

      await assertRejected(publication, NOT_EXACT);
      await publish(publisher.userId, id, [leave(run)]);
    });

    test("the revision that was read is the one that is published", async () => {
      const id = await draft(await createSet());
      await change(author.userId, id, "citation = 'Invented clause 2'");

      for (const revision of [1, 3]) {
        await assertRejected(
          publish(publisher.userId, id, [], { revision }),
          /edited after it was read/
        );
      }
      await publish(publisher.userId, id, [], { revision: 2 });
      await assertRejected(
        publish(publisher.userId, id, [], { revision: 2 }),
        /already published/
      );
      await assertRejected(
        publish(publisher.userId, crypto.randomUUID(), [], { revision: 1 }),
        /was not found/
      );
    });

    test("no statement of a caller publishes a version or records a decision itself", async () => {
      const run = await runOf("2099-01");
      const id = await draft(await createSet());
      const set = `UPDATE ${VERSIONS} SET status = 'published'`;
      const insert = `INSERT INTO ${DECISIONS}
          (tenant_id, rule_version_id, run_id, correction_decision,
           correction_reason)
        VALUES ('${TENANT_A}', '${id}', '${run}', 'no_correction', 'Invented')`;

      await assertRejected(
        change(publisher.userId, id, "status = 'published'"),
        /publication record only/
      );
      await assertRejected(
        asOwner(`${set} WHERE id = '${id}'`),
        /publication record only/
      );
      await assertRejected(
        asActor(TENANT_A, publisher.userId, (tx) => tx.unsafe(insert)),
        /written by a publication only/
      );

      for (const decisions of [null, {}, "[]"]) {
        await assertRejected(
          publish(publisher.userId, id, decisions),
          /carries a list of decisions/
        );
      }
      for (const wrong of [
        { decision: "later" },
        { reason: "ab" },
        { reason: " spaced" },
        { reason: "two\nlines" },
        { reason: "x".repeat(251) }
      ]) {
        await assertRejected(
          publish(publisher.userId, id, [{ ...leave(run), ...wrong }]),
          /violates check/
        );
      }

      await publish(publisher.userId, id, [leave(run)]);

      for (const table of [PUBLICATIONS, DECISIONS]) {
        const column =
          table === DECISIONS
            ? "correction_reason = 'Changed'"
            : "draft_revision = 9";

        for (const statement of [
          `UPDATE ${table} SET ${column}`,
          `DELETE FROM ${table}`
        ]) {
          await assertRejected(
            asActor(TENANT_A, publisher.userId, (tx) => tx.unsafe(statement)),
            /permission denied/
          );
          await assertRejected(asOwner(statement), /never changed or deleted/);
        }

        // A superuser may, so the owner of the tables is the one to ask.
        const truncate = `TRUNCATE ${table}`;
        await assertRejected(
          asActor(TENANT_A, publisher.userId, (tx) => tx.unsafe(truncate)),
          /permission denied/
        );
        await assertRejected(asOwner(truncate), /never deleted/);
      }
    });

    test("one id twice with ON CONFLICT DO NOTHING leaves no version without its record", async () => {
      const set = await createSet();
      const drafts = [await draft(set), await draft(set)];
      const id = crypto.randomUUID();
      const both = () =>
        asActor(
          TENANT_A,
          publisher.userId,
          async (tx) =>
            await tx`
              INSERT INTO awcms_hr_payroll_rule_publications
                (id, tenant_id, rule_version_id, draft_revision, run_decisions)
              VALUES (${id}, ${TENANT_A}, ${drafts[0]!}, 1, '[]'::jsonb),
                     (${id}, ${TENANT_A}, ${drafts[1]!}, 1, '[]'::jsonb)
              ON CONFLICT DO NOTHING
            `
        );

      await both();
      const rows = (await getAdminSql()`
        SELECT id, rule_version_id FROM awcms_hr_payroll_rule_publications
      `) as { id: string; rule_version_id: string }[];

      expect(rows.map((row) => row.rule_version_id).sort()).toEqual(
        [...drafts].sort()
      );
      expect(rows.map((row) => row.id)).not.toContain(id);
      for (const version of drafts) {
        expect((await read(version)).status).toBe("published");
      }

      // The other key of the row: a second record of one version is an error.
      await assertRejected(both(), /already published/);

      const third = await draft(set);
      await assertRejected(
        asActor(
          TENANT_A,
          publisher.userId,
          async (tx) =>
            await tx`
              INSERT INTO awcms_hr_payroll_rule_publications
                (tenant_id, rule_version_id, draft_revision, run_decisions)
              VALUES (${TENANT_A}, ${third}, 1, '[]'::jsonb),
                     (${TENANT_A}, ${third}, 1, '[]'::jsonb)
              ON CONFLICT DO NOTHING
            `
        ),
        /already published/
      );
      expect((await read(third)).status).toBe("draft");
    });

    test("ids and stamps of a caller are not stored", async () => {
      const january = await runOf("2099-01");
      const february = await runOf("2099-02");
      const version = await draft(await createSet());
      const id = crypto.randomUUID();
      const row = (run: string) =>
        `('${id}', '${TENANT_A}', '${version}', '${run}', 'no_correction',
          'Invented', '2000-01-01'`;
      const insert = (columns: string, rows: string) =>
        `INSERT INTO ${DECISIONS} (id, tenant_id, rule_version_id, run_id,
           correction_decision, correction_reason, decided_at${columns})
         VALUES ${rows} ON CONFLICT DO NOTHING`;

      await assertRejected(
        fromAnotherTrigger(
          publisher.userId,
          insert(", decided_by", `${row(january)}, '${author.userId}')`)
        ),
        /stamp is written by the database only/
      );
      await fromAnotherTrigger(
        publisher.userId,
        insert("", `${row(january)}), ${row(february)})`)
      );
      const rows = (await getAdminSql()`
        SELECT id, decided_by, decided_at > '2001-01-01' AS dated_now
        FROM awcms_hr_payroll_rule_run_decisions
      `) as { id: string; decided_by: string; dated_now: boolean }[];

      expect(rows).toHaveLength(2);
      for (const stored of rows) {
        expect(stored.id).not.toBe(id);
        expect(stored.decided_by).toBe(publisher.userId);
        expect(stored.dated_now).toBe(true);
      }

      for (const column of ["created_by", "updated_by", "published_by"]) {
        await assertRejected(
          asActor(TENANT_A, author.userId, (tx) =>
            tx.unsafe(
              `INSERT INTO ${VERSIONS} (tenant_id, rule_set_id, calculation_kind,
                 parameters, result_rounding_mode, result_rounding_unit,
                 effective_from, citation, ${column})
               SELECT tenant_id, rule_set_id, calculation_kind, parameters,
                 result_rounding_mode, result_rounding_unit, effective_from,
                 citation, '${publisher.userId}'
               FROM ${VERSIONS} WHERE id = '${version}'`
            )
          ),
          /stamps are written by the database only/
        );
      }
      await assertRejected(
        asActor(TENANT_A, author.userId, (tx) =>
          tx.unsafe(
            `INSERT INTO ${SETS} (tenant_id, code, selection_basis, created_by)
             VALUES ('${TENANT_A}', 'stamped', 'due_date', '${publisher.userId}')`
          )
        ),
        /stamp is written by the database only/
      );
    });

    test("the runs are locked before the payroll lock of the tenant, as a reversal does", async () => {
      const run = await runOf("2099-01");
      const id = await draft(await createSet());
      let publication: Promise<unknown> = Promise.resolve();

      await getAdminSql().begin(async (tx) => {
        // What a step of a reversal holds when it asks for the payroll lock.
        await tx`SELECT 1 FROM awcms_hr_payroll_runs WHERE id = ${run} FOR UPDATE`;
        publication = publish(publisher.userId, id, [leave(run)]);
        // Handled below; without this a refusal would count as unhandled.
        publication.catch(() => {});

        for (let attempt = 0; attempt < 200; attempt += 1) {
          const [{ waiting }] = (await tx`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE locktype IN ('transactionid', 'tuple') AND NOT granted
          `) as [{ waiting: number }];

          if (waiting > 0) {
            // Free: the publication waits for the run and holds nothing else that
            // a reversal needs. False when the payroll lock is taken first.
            const [{ free }] = (await tx`
              SELECT pg_try_advisory_xact_lock(
                hashtextextended(${`hr_payroll:${TENANT_A}`}, 0)) AS free
            `) as [{ free: boolean }];
            expect(free).toBe(true);

            return;
          }
          await Bun.sleep(25);
        }

        throw new Error("the publication did not wait for the run");
      });

      await publication;
      expect((await read(id)).status).toBe("published");
    });

    test("a support session does not publish", async () => {
      const id = await draft(await createSet());
      await getAdminSql()`
        UPDATE awcms_tenant_users SET principal_kind = 'delegated'
        WHERE id = ${publisher.userId}
      `;

      await assertRejected(publish(publisher.userId, id), /support session/);
      // The depth alone does not stop this one; the guard of the version does.
      await assertRejected(
        fromAnotherTrigger(
          publisher.userId,
          `UPDATE ${VERSIONS} SET status = 'published' WHERE id = '${id}'`
        ),
        /support session/
      );
      expect((await read(id)).status).toBe("draft");
    });

    test("SQL from another trigger does not let the author publish either", async () => {
      const id = await draft(await createSet());

      await assertRejected(
        fromAnotherTrigger(
          author.userId,
          `UPDATE ${VERSIONS} SET status = 'published' WHERE id = '${id}'`
        ),
        /cannot publish it/
      );
    });
  });

  test("an older snapshot is refused for a set and for a version", async () => {
    const set = await createSet();
    const attempt = (statement: string) =>
      getRuntimeSql().begin("isolation level repeatable read", async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
        await tx`SELECT set_config(${ACTOR_SETTING}, ${author.userId}, true)`;
        await tx.unsafe(statement);
      });

    await assertRejected(
      attempt(
        `INSERT INTO ${SETS} (tenant_id, code, selection_basis)
         VALUES ('${TENANT_A}', 'older-snapshot', 'due_date')`
      ),
      /pay_rule_sets: writes require READ COMMITTED/
    );
    await assertRejected(
      attempt(
        `INSERT INTO ${VERSIONS} (tenant_id, rule_set_id, calculation_kind,
           parameters, result_rounding_mode, result_rounding_unit,
           effective_from, citation)
         VALUES ('${TENANT_A}', '${set}', 'fixed', '{"amount": "5"}', 'down', 1,
                 '2099-01-01', 'Invented clause 1')`
      ),
      /pay_rule_versions: writes require READ COMMITTED/
    );
  });

  test("a tenant has at most 200 sets, and a set at most 500 versions", async () => {
    const fill = (from: number, to: number) =>
      asActor(
        TENANT_A,
        author.userId,
        async (tx) =>
          await tx`
            INSERT INTO awcms_hr_pay_rule_sets
              (tenant_id, code, selection_basis, element_kind, element_code,
               counts_in_gross, counts_in_taxable)
            SELECT ${TENANT_A}::uuid, 'set-' || n, 'due_date', 'earning',
                   'sample-allowance', true, true
            FROM generate_series(${from}::int, ${to}::int) AS n
          `
      );
    const set = await createSet();

    await assertRejected(fill(1, 200), /at most 200/);
    await fill(1, 199);
    await assertRejected(createSet("one-more"), /at most 200/);

    await asActor(
      TENANT_A,
      author.userId,
      async (tx) =>
        await tx`
          INSERT INTO awcms_hr_pay_rule_versions
            (tenant_id, rule_set_id, calculation_kind, parameters,
             result_rounding_mode, result_rounding_unit, effective_from, citation)
          SELECT ${TENANT_A}::uuid, ${set}::uuid, 'fixed',
                 ${{ amount: "5" }}::jsonb, 'down', 1, '2099-01-01',
                 'Invented clause 1'
          FROM generate_series(1, 500)
        `
    );
    await assertRejected(draft(set), /at most 500/);
  });
});
