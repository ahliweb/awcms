/**
 * Payout accounts against a real PostgreSQL, as the least-privilege runtime role
 * with FORCE RLS in force (Issue #959, ADR-0137, `sql/1391`).
 *
 * This file attacks what must hold even if the application code were bypassed: no
 * readable account number is accepted, two people put an account in force and never
 * the person it pays, the facts of a row never change, nothing is deleted except a
 * retired account that never paid anybody once its 180 days are over (`sql/1600`),
 * and a key rotation rewrites the stored form and nothing else. The routes, the reveal and
 * the canary search are in `hr-payroll-foundation-api.integration.test.ts`.
 *
 * Every person and account is invented. Gated on `DATABASE_URL`.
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
  addLine,
  approve as approveRun,
  asActor,
  assertRejected,
  CALCULATE,
  cancel,
  createPeriod,
  createRun,
  finalize,
  move,
  PAY,
  seedEmployment,
  seedLogin,
  seedProfile,
  shareAPrincipal,
  type Login
} from "./hr-payroll-run-fixtures";
import { randomRing } from "./identifier-rings";
import {
  analysePayrollCatalog,
  loadPayrollCatalogSnapshot
} from "../../scripts/lib/payroll-catalog-boundary";
import { pinPayrollRetentionRole } from "../../scripts/lib/payroll-retention-role-guards";
import { checkPayrollRetentionRoleGuards } from "../../scripts/security-readiness";
import { runPayoutAccountPurge } from "../../src/modules/hr-payroll/application/hr-payroll-payout-retention-job";
import { resolvePayoutAccountRings } from "../../src/lib/security/payout-account-rings";
import {
  protectAccountNumber,
  type StoredAccount
} from "../../src/modules/hr-payroll/domain/hr-payroll-payout-account";

const TENANT = "a9590000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a9590000-0000-4000-8000-00000000000b";
const TABLE = "awcms_hr_payout_accounts";
const NUMBER = "573918264037";

/** `next` has the new keys first and the old ones behind them. */
const OLD = { encryption: randomRing(["e1"]), hash: randomRing(["h1"]) };
const NEXT = {
  encryption: `${randomRing(["e2"])},${OLD.encryption}`,
  hash: `${randomRing(["h2"])},${OLD.hash}`
};

function ringsOf(source: { encryption: string; hash: string }) {
  const resolved = resolvePayoutAccountRings({
    HR_PAYOUT_ENCRYPTION_KEYS: source.encryption,
    HR_PAYOUT_HASH_KEYS: source.hash
  } as unknown as NodeJS.ProcessEnv);

  if (!resolved.ok) throw new Error(resolved.reason);

  return resolved.rings;
}

function protect(
  id: string,
  number = NUMBER,
  source = OLD,
  tenantId = TENANT
): StoredAccount & { account_mask: string } {
  return protectAccountNumber(
    number,
    { tenantId, rowId: id, scheme: "bank" },
    ringsOf(source)
  );
}

type Values = Partial<StoredAccount> & {
  number?: string;
  bank?: string;
  holder?: string;
  mask?: string;
  scheme?: string;
  tenantId?: string;
};

function add(
  actor: string | null,
  employmentId: string,
  values: Values = {}
): Promise<string> {
  const id = crypto.randomUUID();
  const tenantId = values.tenantId ?? TENANT;
  const stored = protect(id, values.number, OLD, tenantId);

  return asActor(tenantId, actor, async (tx) => {
    await tx`
      INSERT INTO awcms_hr_payout_accounts
        (id, tenant_id, employment_id, payout_scheme, bank_code, holder_name,
         account_ciphertext, account_hash, hash_key_id, account_mask)
      VALUES (${id}, ${tenantId}, ${employmentId}, ${values.scheme ?? "bank"},
              ${values.bank ?? "014"}, ${values.holder ?? "Invented Holder"},
              ${values.account_ciphertext ?? stored.account_ciphertext},
              ${values.account_hash ?? stored.account_hash},
              ${values.hash_key_id ?? stored.hash_key_id},
              ${values.mask ?? stored.account_mask})`;

    return id;
  });
}

/** One UPDATE of one row; `set` is SQL written in this file only. */
function update(actor: string | null, id: string, set: string) {
  return asActor(
    TENANT,
    actor,
    async (tx) =>
      (await tx.unsafe(
        `UPDATE ${TABLE} SET ${set} WHERE id = '${id}' RETURNING id`
      )) as unknown[]
  );
}

const approve = (actor: string | null, id: string) =>
  update(actor, id, "status = 'approved'");
const retire = (actor: string | null, id: string) =>
  update(
    actor,
    id,
    "status = 'retired', retired_reason_code = 'account_closed'"
  );

async function rowOf(id: string): Promise<Record<string, unknown>> {
  return (
    (await getAdminSql()`
      SELECT * FROM awcms_hr_payout_accounts WHERE id = ${id}`) as Record<
      string,
      unknown
    >[]
  )[0]!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("payout account database invariants (Issue #959)", () => {
  let maker: Login;
  let checker: Login;
  let employment: string;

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
      VALUES (${TENANT}, 'payout-a', 'Payout A'),
             (${OTHER_TENANT}, 'payout-b', 'Payout B')`;
    maker = await seedLogin(TENANT);
    checker = await seedLogin(TENANT);
    employment = await seedEmployment(TENANT);
  });

  test("RLS is forced, the runtime role cannot remove a row, and the worker has nothing", async () => {
    const [flags] = (await getAdminSql()`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
      FROM pg_class WHERE relname = ${TABLE}`) as unknown[];
    const grants = (await getAdminSql()`
      SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS may
      FROM information_schema.role_table_grants
      WHERE table_name = ${TABLE}
        AND grantee IN ('awcms_app', 'awcms_worker', 'PUBLIC')
      GROUP BY grantee`) as unknown[];

    expect(flags).toEqual({ enabled: true, forced: true });
    expect(grants).toEqual([
      { grantee: "awcms_app", may: "INSERT,SELECT,UPDATE" }
    ]);
    await assertRejected(
      getWorkerRoleSql()`SELECT 1 FROM awcms_hr_payout_accounts`,
      /permission denied/
    );
  });

  test("a tenant neither reads nor changes nor names another tenant's rows", async () => {
    const id = await add(maker.userId, employment);
    const stranger = await seedLogin(OTHER_TENANT);
    const theirs = await seedEmployment(OTHER_TENANT);

    await asActor(OTHER_TENANT, stranger.userId, async (tx) => {
      expect(await tx`SELECT id FROM awcms_hr_payout_accounts`).toHaveLength(0);
      expect(
        await tx`UPDATE awcms_hr_payout_accounts SET status = 'approved'
                 WHERE id = ${id} RETURNING id`
      ).toHaveLength(0);
    });
    await assertRejected(
      add(maker.userId, theirs),
      /the employment was not found|foreign key/
    );
    await assertRejected(
      add(stranger.userId, employment),
      /not an active user of this tenant/
    );
  });

  test("a readable number is refused in every column that could take it", async () => {
    const [ciphertext, hash, mask, bank, holder] = [
      "ciphertext",
      "hash",
      "mask",
      "bank_code",
      "holder_name"
    ].map((name) => new RegExp(`awcms_hr_payout_accounts_${name}_check`));

    for (const [values, expected] of [
      [{ account_ciphertext: NUMBER }, ciphertext],
      // Encrypted without the tenant and the row (version 1).
      [
        {
          account_ciphertext: `v1:e1:${"A".repeat(16)}:${"A".repeat(22)}:AAAAAAA`
        },
        ciphertext
      ],
      [{ account_hash: NUMBER }, hash],
      [{ hash_key_id: "h9" }, hash],
      [{ mask: NUMBER }, mask],
      [{ mask: "****64037" }, mask],
      [{ bank: NUMBER }, bank],
      [{ bank: "bank x" }, bank],
      // An IBAN, and account numbers that start with letters.
      [{ bank: "NO9386011117947" }, bank],
      [{ bank: "AB1234567890" }, bank],
      [{ bank: "A12345" }, bank],
      [{ holder: `Holder ${NUMBER}` }, holder],
      [{ holder: "" }, holder],
      [{ holder: "Two\nLines" }, holder],
      [{ scheme: "cheque" }, /awcms_hr_payout_accounts_scheme_check/]
    ] as [Values, RegExp][]) {
      await assertRejected(add(maker.userId, employment, values), expected);
    }
  });

  test("a numeric code, a name and a BIC of eight or eleven characters are bank codes", async () => {
    for (const bank of ["014", "BCA", "BPR1234", "CENAIDJA", "CHASUS33500"]) {
      const id = await add(maker.userId, await seedEmployment(TENANT), {
        bank
      });

      expect((await rowOf(id)).bank_code).toBe(bank);
    }
  });

  test("the database writes who and when; without an actor nothing is written", async () => {
    await assertRejected(add(null, employment), /no actor is set/);

    const id = await add(maker.userId, employment);

    for (const run of [approve, retire]) {
      await assertRejected(run(null, id), /no actor is set/);
    }

    for (const stamp of [
      `approved_by = '${checker.userId}'`,
      "approved_at = now()",
      `retired_by = '${checker.userId}'`,
      "retired_at = now()"
    ]) {
      await assertRejected(
        update(checker.userId, id, `status = 'approved', ${stamp}`),
        /a stamp is written by the database only/
      );
    }

    await assertRejected(
      asActor(
        TENANT,
        maker.userId,
        async (tx) =>
          await tx`
          INSERT INTO awcms_hr_payout_accounts
            (id, tenant_id, employment_id, payout_scheme, bank_code, holder_name,
             account_ciphertext, account_hash, hash_key_id, account_mask, proposed_by)
          SELECT gen_random_uuid(), tenant_id, employment_id, payout_scheme, bank_code,
                 holder_name, account_ciphertext, account_hash, hash_key_id,
                 account_mask, ${checker.userId}
          FROM awcms_hr_payout_accounts WHERE id = ${id}`
      ),
      /a stamp is written by the database only/
    );

    await approve(checker.userId, id);
    expect(await rowOf(id)).toMatchObject({
      status: "approved",
      proposed_by: maker.userId,
      approved_by: checker.userId,
      retired_by: null
    });

    await retire(maker.userId, id);
    expect(await rowOf(id)).toMatchObject({
      status: "retired",
      retired_by: maker.userId,
      retired_reason_code: "account_closed",
      approved_by: checker.userId
    });
  });

  test("the person who added an account cannot approve it, also with another login", async () => {
    const id = await add(maker.userId, employment);
    const sameProfile = await seedLogin(TENANT, maker.profileId);
    const samePrincipal = await seedLogin(TENANT);
    await shareAPrincipal(maker, samePrincipal);

    for (const login of [maker, sameProfile, samePrincipal]) {
      await assertRejected(
        approve(login.userId, id),
        /the person who added it cannot approve it/
      );
    }
    expect(await approve(checker.userId, id)).toHaveLength(1);
  });

  test("the person who is paid adds, approves and retires nothing", async () => {
    const payee = await seedLogin(TENANT);
    const second = await seedLogin(TENANT, payee.profileId);
    const own = await seedEmployment(TENANT, { profileId: payee.profileId });
    const id = await add(maker.userId, own);

    for (const login of [payee, second]) {
      for (const run of [
        () => add(login.userId, own, { number: "20000000002" }),
        () => approve(login.userId, id),
        () => retire(login.userId, id)
      ]) {
        await assertRejected(run(), /their own account/);
      }
    }
  });

  test("nobody approves what the person who is paid proposed, also when the link came later", async () => {
    const id = await add(maker.userId, employment);

    await getAdminSql()`
      UPDATE awcms_hr_employments SET last_tenant_user_id = ${maker.userId}
      WHERE id = ${employment}`;
    await assertRejected(
      approve(checker.userId, id),
      /the person who added it is paid by it/
    );
    expect(await retire(checker.userId, id)).toHaveLength(1);
  });

  test("a row is born proposed, moves forward only, and a retired one is final", async () => {
    const id = await add(maker.userId, employment);

    await assertRejected(
      asActor(
        TENANT,
        maker.userId,
        async (tx) =>
          await tx`
          INSERT INTO awcms_hr_payout_accounts
            (id, tenant_id, employment_id, payout_scheme, bank_code, holder_name,
             account_ciphertext, account_hash, hash_key_id, account_mask, status)
          SELECT gen_random_uuid(), tenant_id, employment_id, payout_scheme, bank_code,
                 holder_name, account_ciphertext, account_hash, hash_key_id,
                 account_mask, 'approved'
          FROM awcms_hr_payout_accounts WHERE id = ${id}`
      ),
      /born proposed/
    );
    await assertRejected(
      update(checker.userId, id, "status = 'retired'"),
      /awcms_hr_payout_accounts_lifecycle_check/
    );
    await assertRejected(
      update(
        checker.userId,
        id,
        "status = 'retired', retired_reason_code = 'Free text'"
      ),
      /awcms_hr_payout_accounts_reason_check/
    );
    await approve(checker.userId, id);
    await assertRejected(
      update(checker.userId, id, "status = 'proposed'"),
      /is not a permitted transition/
    );
    await retire(checker.userId, id);

    for (const status of ["proposed", "approved"]) {
      await assertRejected(
        update(checker.userId, id, `status = '${status}'`),
        /is not a permitted transition/
      );
    }
  });

  test("no fact changes, before or together with a decision, not even for the owner role", async () => {
    const id = await add(maker.userId, employment);
    const other = await seedEmployment(TENANT);

    for (const fact of [
      "id = gen_random_uuid()",
      `employment_id = '${other}'`,
      "payout_scheme = 'wallet'",
      "bank_code = '008'",
      "holder_name = 'Somebody Else'",
      "account_mask = '****'",
      `proposed_by = '${checker.userId}'`,
      "proposed_at = now()"
    ]) {
      for (const set of [fact, `status = 'approved', ${fact}`]) {
        await assertRejected(
          update(checker.userId, id, set),
          /the facts of an account are immutable/
        );
      }
    }

    // A decision cannot carry another account in with it.
    const fresh = protect(id, "20000000002", NEXT);
    await assertRejected(
      update(
        checker.userId,
        id,
        `status = 'approved', account_ciphertext = '${fresh.account_ciphertext}'`
      ),
      /the facts of an account are immutable/
    );
    await assertRejected(
      getOwnerSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
        await tx`UPDATE awcms_hr_payout_accounts SET bank_code = '008' WHERE id = ${id}`;
      }),
      /the facts of an account are immutable/
    );
  });

  test("a DELETE and a TRUNCATE are refused for the runtime role and for the owner", async () => {
    const id = await add(maker.userId, employment);

    await assertRejected(
      asActor(
        TENANT,
        maker.userId,
        async (tx) =>
          await tx`DELETE FROM awcms_hr_payout_accounts WHERE id = ${id}`
      ),
      /permission denied/
    );
    await assertRejected(
      getOwnerSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
        await tx`DELETE FROM awcms_hr_payout_accounts WHERE id = ${id}`;
      }),
      /never paid anybody is deleted/
    );
    // With CASCADE: a payslip refers to an account (Issue #961), so a plain
    // TRUNCATE would stop at the foreign key before any trigger is asked.
    await assertRejected(
      getOwnerSql()`TRUNCATE awcms_hr_payout_accounts CASCADE`,
      /never deleted/
    );
    expect(await rowOf(id)).toMatchObject({ id });
  });

  test("one account in force and one open proposal per employment, and the same account once", async () => {
    const first = await add(maker.userId, employment);

    await assertRejected(
      add(maker.userId, employment, { number: "20000000002" }),
      /awcms_hr_payout_accounts_state_key/
    );
    await approve(checker.userId, first);
    await assertRejected(
      add(maker.userId, employment),
      /awcms_hr_payout_accounts_account_key/
    );

    const second = await add(maker.userId, employment, {
      number: "20000000002"
    });
    await assertRejected(
      approve(checker.userId, second),
      /awcms_hr_payout_accounts_state_key/
    );
    await retire(checker.userId, first);
    expect(await approve(checker.userId, second)).toHaveLength(1);
    // Retired, so it can come back; and somebody else may have the same account.
    await add(maker.userId, employment);
    await add(maker.userId, await seedEmployment(TENANT));
  });

  test("a deleted employment gets no account, and its account can still be retired", async () => {
    const id = await add(maker.userId, employment);
    await getAdminSql()`
      UPDATE awcms_hr_employments SET deleted_at = now() WHERE id = ${employment}`;

    await assertRejected(
      approve(checker.userId, id),
      /the employment is deleted/
    );
    await assertRejected(
      add(maker.userId, employment, { number: "20000000002" }),
      /the employment is deleted/
    );
    expect(await retire(checker.userId, id)).toHaveLength(1);
  });

  test("two approvals at the same moment put one account in force", async () => {
    const id = await add(maker.userId, employment);
    const third = await seedLogin(TENANT);
    const results = await Promise.allSettled([
      approve(checker.userId, id),
      approve(third.userId, id)
    ]);

    // The second waits for the first and then changes nothing: the row it finds is
    // approved already, and an UPDATE to the same state is no key rotation.
    expect(
      results.filter((result) => result.status === "fulfilled")
    ).toHaveLength(1);
    expect((await rowOf(id)).status).toBe("approved");
  });

  test("a rotation replaces the stored form under another key, in every state, and nothing else", async () => {
    const id = await add(maker.userId, employment);
    const next = protect(id, NUMBER, NEXT);
    const sameKey = protect(id);
    const set = (values: StoredAccount) =>
      `account_ciphertext = '${values.account_ciphertext}',
       account_hash = '${values.account_hash}',
       hash_key_id = '${values.hash_key_id}'`;

    // A fresh ciphertext of the same key, and no change at all.
    for (const values of [
      { ...next, account_ciphertext: sameKey.account_ciphertext },
      sameKey
    ]) {
      await assertRejected(
        update(checker.userId, id, set(values)),
        /replaced only under another key/
      );
    }
    await assertRejected(update(null, id, set(next)), /no actor is set/);
    await assertRejected(
      update(checker.userId, id, "status = status"),
      /replaced only under another key/
    );

    await retire(maker.userId, id);
    const before = await rowOf(id);
    // The person who added it may do it: which account it is does not change.
    expect(await update(maker.userId, id, set(next))).toHaveLength(1);
    expect(await rowOf(id)).toEqual({
      ...before,
      account_ciphertext: next.account_ciphertext,
      account_hash: next.account_hash,
      hash_key_id: next.hash_key_id
    });
  });

  test("what the comment in sql/1391 says about raw SQL is true: the setting is the caller's", async () => {
    // One session of the runtime role, two names. No handler lets anybody do this.
    const id = await add(maker.userId, employment);
    const rows = await getRuntimeSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true),
                      set_config('awcms.hr_payroll.actor_user_id', ${checker.userId}, true)`;

      return await tx`
        UPDATE awcms_hr_payout_accounts SET status = 'approved'
        WHERE id = ${id} RETURNING approved_by`;
    });

    expect(rows[0].approved_by).toBe(checker.userId);
  });

  describe("a change after the approval of a run (Issue #960, sql/1470)", () => {
    const CHANGED = /a payout account changed after the approval/;
    let payer: Login;
    let run: string;

    beforeEach(async () => {
      payer = await seedLogin(TENANT);
      const period = await createPeriod(TENANT, maker.userId, "2099-01");
      run = await createRun(TENANT, maker.userId, period);
      await addLine(TENANT, maker.userId, run, employment);
      await move(TENANT, maker.userId, run, CALCULATE);
    });

    const step = (who: Login, change: string) =>
      move(TENANT, who.userId, run, change);

    async function inForce(number = NUMBER, of = employment): Promise<string> {
      const id = await add(maker.userId, of, { number });
      await approve(checker.userId, id);

      return id;
    }

    test("what was settled before the approval, or never in force, changes nothing", async () => {
      await retire(maker.userId, await inForce("20000000001"));
      await inForce();
      await step(checker, approveRun(1));
      await retire(
        maker.userId,
        await add(maker.userId, employment, {
          number: "20000000002"
        })
      );
      await add(maker.userId, employment, { number: "20000000003" });
      // Another employment, which this run does not pay.
      await inForce("20000000004", await seedEmployment(TENANT));

      await step(checker, finalize(1));
      await step(payer, PAY);
    });

    test("an account put in force after the approval refuses finalize; cancel stays open", async () => {
      await step(checker, approveRun(1));
      await inForce();

      await assertRejected(step(checker, finalize(1)), CHANGED);
      await step(maker, cancel());
    });

    test("an account retired after the approval refuses finalize", async () => {
      const account = await inForce();
      await step(checker, approveRun(1));
      await retire(maker.userId, account);

      await assertRejected(step(checker, finalize(1)), CHANGED);
    });

    test("an account replaced after finalize refuses the payment", async () => {
      const account = await inForce();
      await step(checker, approveRun(1));
      await step(checker, finalize(1));
      await retire(maker.userId, account);
      await inForce("20000000001");

      await assertRejected(step(payer, PAY), CHANGED);
    });

    /** Holds `write` open; `waiting` must not finish before it commits. */
    async function behind(
      actor: Login,
      write: (tx: Bun.TransactionSQL) => Promise<unknown>,
      waiting: () => Promise<unknown>
    ): Promise<string> {
      const written = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const writing = asActor(TENANT, actor.userId, async (tx) => {
        await write(tx);
        written.resolve();
        await gate.promise;
      });
      await written.promise;
      let settled = false;
      const second = waiting().then(
        () => "done",
        (error: Error) => error.message
      );
      void second.then(() => {
        settled = true;
      });
      await Bun.sleep(300);
      expect(settled).toBe(false);
      gate.resolve();
      await writing;

      return await second;
    }

    const approving = (account: string) => (tx: Bun.TransactionSQL) =>
      tx`UPDATE awcms_hr_payout_accounts SET status = 'approved'
         WHERE id = ${account}`;

    test("a finalization waits for an account that is being approved, and is refused", async () => {
      await step(checker, approveRun(1));
      const account = await add(maker.userId, employment);

      expect(
        await behind(checker, approving(account), () =>
          step(checker, finalize(1))
        )
      ).toMatch(CHANGED);
    });

    test("an approval of the run waits for it too, and then covers it", async () => {
      const account = await add(maker.userId, employment);

      expect(
        await behind(checker, approving(account), () =>
          step(checker, approveRun(1))
        )
      ).toBe("done");
      await step(checker, finalize(1));
    });

    test("an account approval waits for an approval of the run, and then counts as a change", async () => {
      const account = await add(maker.userId, employment);

      expect(
        await behind(
          checker,
          (tx) =>
            tx.unsafe(
              `UPDATE awcms_hr_payroll_runs SET ${approveRun(1)} WHERE id = '${run}'`
            ),
          () => approve(checker.userId, account)
        )
      ).toBe("done");
      await assertRejected(step(checker, finalize(1)), CHANGED);
    });

    test("a payment waits for a retirement that is being written, and is refused", async () => {
      const account = await inForce();
      await step(checker, approveRun(1));
      await step(checker, finalize(1));

      expect(
        await behind(
          maker,
          (tx) =>
            tx`UPDATE awcms_hr_payout_accounts
               SET status = 'retired', retired_reason_code = 'account_closed'
               WHERE id = ${account}`,
          () => step(payer, PAY)
        )
      ).toMatch(CHANGED);
    });

    test("one changed account among several employees refuses; an employee with no net pay does not", async () => {
      const second = await seedEmployment(TENANT);
      const unpaid = await seedEmployment(TENANT);
      await addLine(TENANT, maker.userId, run, second);
      await addLine(TENANT, maker.userId, run, unpaid, {
        kind: "employer_contribution"
      });
      await step(maker, CALCULATE);
      await step(checker, approveRun(2));

      await inForce("20000000001", unpaid);
      await step(checker, finalize(2));
      await inForce("20000000002", second);

      await assertRejected(step(payer, PAY), CHANGED);
    });
  });

  describe("the purge of retired accounts that never paid anybody (sql/1600)", () => {
    /** Moves the stamps of an account into the past; the guard writes them otherwise. */
    const age = (id: string, days: number) =>
      getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_hr_payout_accounts
          SET proposed_at = proposed_at - make_interval(days => ${days}),
              approved_at = approved_at - make_interval(days => ${days}),
              retired_at = retired_at - make_interval(days => ${days})
          WHERE id = ${id}`;
      });

    /** As the scheduled job calls it: the worker role, one tenant. */
    const purge = (dryRun = false, tenantId = TENANT): Promise<number> =>
      getWorkerRoleSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        const rows = (await tx`
          SELECT awcms_hr_payroll_purge_retired_payout_accounts(
            ${tenantId}::uuid, 100, ${dryRun}
          ) AS count`) as { count: number }[];

        return rows[0]!.count;
      });

    const ids = async (): Promise<string[]> =>
      (
        (await getAdminSql()`
          SELECT id FROM awcms_hr_payout_accounts
          WHERE tenant_id = ${TENANT}`) as { id: string }[]
      )
        .map((row) => row.id)
        .sort();

    async function retired(
      options: { approved?: boolean; days?: number; of?: string } = {}
    ): Promise<string> {
      const id = await add(maker.userId, options.of ?? employment);
      if (options.approved) await approve(checker.userId, id);
      await retire(maker.userId, id);
      await age(id, options.days ?? 181);

      return id;
    }

    test("only a retired account of 180 days goes; a dry run counts and keeps", async () => {
      const young = await retired({ days: 179 });
      const proposal = await retired();
      const unused = await retired({ approved: true });
      const live = await add(maker.userId, employment);
      await age(live, 400);

      expect(await purge(true)).toBe(2);
      expect(await ids()).toEqual([young, proposal, unused, live].sort());
      expect(await purge()).toBe(2);
      expect(await ids()).toEqual([young, live].sort());
      expect(await purge()).toBe(0);
    });

    test("a row the purge keeps is refused to a DELETE of the owner too", async () => {
      const young = await retired({ days: 179 });

      await assertRejected(
        getOwnerSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
          await tx`DELETE FROM awcms_hr_payout_accounts WHERE id = ${young}`;
        }),
        /never paid anybody is deleted/
      );
    });

    test("the worker counts only its transaction tenant, and the runtime role may not call it", async () => {
      await retired();

      await assertRejected(
        getWorkerRoleSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${OTHER_TENANT}, true)`;
          await tx`SELECT awcms_hr_payroll_purge_retired_payout_accounts(
            ${TENANT}::uuid, 100, false)`;
        }),
        /only for the transaction tenant/
      );
      await assertRejected(
        asActor(
          TENANT,
          maker.userId,
          async (tx) =>
            await tx`SELECT awcms_hr_payroll_purge_retired_payout_accounts(
              ${TENANT}::uuid, 100, false)`
        ),
        /permission denied/
      );
      expect(await purge(false, OTHER_TENANT)).toBe(0);
      expect(await ids()).toHaveLength(1);
    });

    test("an account that a run might have paid is kept, also unrecorded", async () => {
      const period = await createPeriod(TENANT, maker.userId, "2099-01");
      const run = await createRun(TENANT, maker.userId, period);
      await addLine(TENANT, maker.userId, run, employment);
      await move(TENANT, maker.userId, run, CALCULATE);

      const used = await add(maker.userId, employment);
      await approve(checker.userId, used);
      // Approved, never recorded as paid: the transfer may have been sent.
      await move(TENANT, checker.userId, run, approveRun(1));
      await retire(maker.userId, used);
      // A proposal nobody approved was paid nothing, whatever the runs say.
      const proposal = await add(maker.userId, employment, {
        number: "20000000002"
      });
      await retire(maker.userId, proposal);
      for (const id of [used, proposal]) await age(id, 181);
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_hr_payroll_runs
          SET approved_at = approved_at - interval '181 days 1 second'
          WHERE id = ${run}`;
      });

      expect(await purge()).toBe(1);
      expect(await ids()).toEqual([used]);

      // Recorded as paid before the account came into force: it paid another.
      const payer = await seedLogin(TENANT);
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_hr_payroll_runs
          SET status = 'paid', finalized_at = now() - interval '300 days',
              finalized_by = ${checker.userId}, finalized_revision = approved_revision,
              paid_at = now() - interval '300 days', paid_by = ${payer.userId}
          WHERE id = ${run}`;
      });
      expect(await purge()).toBe(1);
    });

    // One test for each end of a run, so that each line of the predicate that
    // compares that stamp with the approval of the account is held on its own.
    test.each(["paid", "cancelled"] as const)(
      "a run %s after the account came into force keeps it",
      async (end) => {
        const period = await createPeriod(TENANT, maker.userId, "2099-01");
        const run = await createRun(TENANT, maker.userId, period);
        await addLine(TENANT, maker.userId, run, employment);
        await move(TENANT, maker.userId, run, CALCULATE);

        const used = await add(maker.userId, employment);
        await approve(checker.userId, used);
        await move(TENANT, checker.userId, run, approveRun(1));
        if (end === "paid") {
          const payer = await seedLogin(TENANT);
          await move(TENANT, checker.userId, run, finalize(1));
          await move(TENANT, payer.userId, run, PAY);
        } else {
          await move(TENANT, checker.userId, run, cancel());
        }
        await retire(maker.userId, used);
        await age(used, 181);
        // The run keeps its place between the approval and the retirement.
        await getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            UPDATE awcms_hr_payroll_runs
            SET approved_at = approved_at - make_interval(days => 181),
                finalized_at = finalized_at - make_interval(days => 181),
                paid_at = paid_at - make_interval(days => 181),
                cancelled_at = cancelled_at - make_interval(days => 181)
            WHERE id = ${run}`;
        });
        expect(
          await getAdminSql()`
            SELECT 1 FROM awcms_hr_payroll_runs r
            JOIN awcms_hr_payout_accounts a ON a.id = ${used}
            WHERE r.id = ${run} AND r.approved_at < a.retired_at
              AND coalesce(r.paid_at, r.cancelled_at) >= a.approved_at`
        ).toHaveLength(1);

        expect(await purge()).toBe(0);
        expect(await ids()).toEqual([used]);
      }
    );

    test("a legal hold on an hr_payroll descriptor or on the tenant keeps everything", async () => {
      await retired();

      for (const key of ["hr_payroll.payout_accounts", null]) {
        const [hold] = (await getAdminSql()`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason,
             authority_reference, requested_by)
          VALUES (${TENANT}, ${key}, 'invented', 'invented', 'invented',
                  ${maker.userId})
          RETURNING id`) as { id: string }[];

        expect(await purge()).toBe(0);
        await getAdminSql()`
          UPDATE awcms_data_lifecycle_legal_holds
          SET status = 'released', released_by = ${checker.userId},
              release_reason = 'invented'
          WHERE id = ${hold!.id}`;
      }

      expect(await purge()).toBe(1);
    });

    test("a processing restriction on the paid person keeps that person's rows", async () => {
      const profileId = await seedProfile(TENANT);
      const restricted = await seedEmployment(TENANT, { profileId });
      const held = await retired({ of: restricted });
      await retired();
      await getAdminSql()`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${TENANT}, ${profileId}, now(), 'invented', ${maker.userId})`;

      expect(await purge()).toBe(1);
      expect(await ids()).toEqual([held]);
    });

    test("the job counts on a dry run, deletes, and records the count only", async () => {
      await retired();
      const run = (dryRun: boolean) =>
        runPayoutAccountPurge(getWorkerRoleSql(), {
          dryRun,
          correlationId: "test-payout-purge",
          runId: "test-payout-purge-run",
          signal: new AbortController().signal
        });

      expect((await run(true)).accounts).toBe(1);
      expect(await ids()).toHaveLength(1);
      expect(await run(false)).toMatchObject({
        accounts: 1,
        failedTenants: []
      });
      expect(await ids()).toHaveLength(0);
      expect(
        await getAdminSql()`
          SELECT attributes, resource_id FROM awcms_audit_events
          WHERE tenant_id = ${TENANT}
            AND action = 'hr_payroll.payout_account.retention_purged'`
      ).toEqual([{ attributes: { accountsPurged: 1 }, resource_id: null }]);
    });

    describe("the role that owns the purge can do nothing else (ADR-0175)", () => {
      const ROLE = "awcms_payroll_retention";

      /** One statement as the role, in one tenant; always rolled back. */
      const asRole = async (
        statement: string,
        tenantId = TENANT
      ): Promise<unknown[]> => {
        const done = new Error("rolled back");
        let rows: unknown[] = [];

        try {
          await getAdminSql().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
            await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);
            rows = [...((await tx.unsafe(statement)) as unknown[])];
            throw done;
          });
        } catch (error) {
          if (error !== done) throw error;
        }

        return rows;
      };

      test("other columns, other tables and every other write are refused", async () => {
        const id = await retired();

        expect(
          await asRole(`SELECT id, status, retired_at FROM ${TABLE}`)
        ).toHaveLength(1);

        for (const statement of [
          `SELECT account_ciphertext FROM ${TABLE}`,
          `SELECT account_hash FROM ${TABLE}`,
          `SELECT holder_name FROM ${TABLE}`,
          `SELECT * FROM ${TABLE}`,
          `UPDATE ${TABLE} SET retired_at = now() WHERE id = '${id}'`,
          `INSERT INTO ${TABLE} (id) VALUES (gen_random_uuid())`,
          `TRUNCATE ${TABLE}`,
          "SELECT amount FROM awcms_hr_payroll_run_lines",
          "DELETE FROM awcms_hr_payroll_run_lines",
          "SELECT net_total FROM awcms_hr_payroll_runs",
          "DELETE FROM awcms_hr_payroll_runs",
          "DELETE FROM awcms_hr_employments",
          "SELECT reason FROM awcms_data_lifecycle_legal_holds",
          "UPDATE awcms_data_lifecycle_legal_holds SET status = 'released'",
          "DELETE FROM awcms_processing_restrictions",
          "SELECT id FROM awcms_tenants",
          "SELECT id FROM awcms_audit_events",
          "SELECT id FROM awcms_hr_compensation",
          `CREATE TABLE awcms_probe_retention (id int)`
        ]) {
          await assertRejected(asRole(statement), /permission denied/);
        }

        expect(await ids()).toEqual([id]);
      });

      test("the role sees and deletes only the transaction tenant's rows", async () => {
        const id = await retired();

        expect(
          await asRole(`SELECT id FROM ${TABLE}`, OTHER_TENANT)
        ).toHaveLength(0);
        expect(
          await asRole(
            `DELETE FROM ${TABLE} WHERE id = '${id}' RETURNING id`,
            OTHER_TENANT
          )
        ).toHaveLength(0);
        expect(await purge(false, OTHER_TENANT)).toBe(0);
        expect(await ids()).toEqual([id]);
      });

      /** Both gates, read inside a transaction that is rolled back. */
      const findingsAfter = async (statement: string) => {
        const done = new Error("rolled back");
        const found = { catalog: [] as string[], pin: [] as string[] };

        try {
          await getAdminSql().begin(async (tx) => {
            if (statement !== "") await tx.unsafe(statement);
            const db = tx as unknown as Bun.SQL;
            const snapshot = await loadPayrollCatalogSnapshot(
              db as unknown as Parameters<typeof loadPayrollCatalogSnapshot>[0]
            );
            found.catalog = analysePayrollCatalog(snapshot).map(
              (finding) => finding.code
            );
            found.pin = await pinPayrollRetentionRole(db);
            throw done;
          });
        } catch (error) {
          if (error !== done) throw error;
        }

        return found;
      };

      test("the role as sql/1600 leaves it passes both gates", async () => {
        expect(await findingsAfter("")).toEqual({ catalog: [], pin: [] });
        expect((await checkPayrollRetentionRoleGuards()).status).toBe("pass");
      });

      test.each([
        [`GRANT SELECT (account_ciphertext) ON ${TABLE} TO ${ROLE}`],
        [`GRANT SELECT ON ${TABLE} TO ${ROLE}`],
        [`GRANT UPDATE ON ${TABLE} TO ${ROLE}`],
        [`GRANT INSERT ON ${TABLE} TO ${ROLE}`],
        [`GRANT SELECT (amount) ON awcms_hr_payroll_run_lines TO ${ROLE}`],
        [`GRANT DELETE ON awcms_hr_payroll_runs TO ${ROLE}`],
        [`GRANT SELECT (id) ON awcms_hr_commission_accruals TO ${ROLE}`]
      ])("a widened payroll grant turns both gates red: %s", async (grant) => {
        const found = await findingsAfter(grant);

        expect(found.catalog).toContain("payroll-grant");
        expect(found.pin.join("; ")).toContain("holds more than");
      });

      test.each([
        [`GRANT SELECT ON awcms_tenants TO ${ROLE}`, "holds more than"],
        [
          `GRANT UPDATE (status) ON awcms_processing_restrictions TO ${ROLE}`,
          "holds more than"
        ],
        [`GRANT CREATE ON SCHEMA public TO ${ROLE}`, "can CREATE"],
        [`ALTER ROLE ${ROLE} LOGIN`, "can LOG IN"],
        [`ALTER ROLE ${ROLE} BYPASSRLS`, "bypasses RLS"],
        [`GRANT awcms_app TO ${ROLE}`, "is a member of"]
      ])("a widened role turns the pin red: %s", async (change, finding) => {
        expect((await findingsAfter(change)).pin.join("; ")).toContain(finding);
      });

      test("a member of the role, or a second function it owns, is a finding", async () => {
        const member = await findingsAfter(`GRANT ${ROLE} TO awcms_app`);

        expect(member.catalog).toContain("payroll-role-membership");
        expect(member.pin.join("; ")).toContain("has members");

        const owned = await findingsAfter(
          `CREATE FUNCTION awcms_hr_payroll_probe_owned() RETURNS integer
             LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
             AS 'SELECT 1';
           REVOKE ALL ON FUNCTION awcms_hr_payroll_probe_owned() FROM PUBLIC;
           ALTER FUNCTION awcms_hr_payroll_probe_owned() OWNER TO ${ROLE}`
        );

        expect(owned.catalog).toContain("payroll-owner");
        expect(owned.pin.join("; ")).toContain("owns ");
      });
    });
  });
});
