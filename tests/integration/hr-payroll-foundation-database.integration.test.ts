/**
 * The first hr_payroll tables against a real PostgreSQL, as the least-privilege
 * runtime role, with FORCE RLS in force (Issue #957, ADR-0132, ADR-0136).
 *
 * This file attacks what must hold even if the application code were bypassed:
 *
 *   * RLS and composite keys: no row and no actor stamp crosses tenants;
 *   * PS-05: the DATABASE writes every actor stamp, from the transaction's own
 *     setting; a missing actor and a stamp sent by the caller are refused;
 *   * a compensation version is proposed by one person and approved by another,
 *     and never by the person who is paid by it (PS-01), also when that person
 *     uses a second login;
 *   * the facts of a version and of a period never change, no row is deleted or
 *     truncated, and that binds the owner of the tables too (ADR-0132 section 8);
 *   * the pay in force in a LOCKED period cannot change afterwards, also when
 *     the lock and the approval run at the same moment;
 *   * the segregation mode is `strict` for a tenant without a settings row, and
 *     the database itself says so, not only the handler.
 *
 * Every person and amount is invented. Gated on `DATABASE_URL`.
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
  assertRejected as assertRejectedByDatabase,
  getAdminSql,
  getOwnerSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  decideCompensation,
  getCompensation,
  listCompensation,
  proposeCompensation
} from "../../src/modules/hr-payroll/application/hr-payroll-compensation-store";
import {
  createPeriod as storePeriod,
  listPeriods
} from "../../src/modules/hr-payroll/application/hr-payroll-period-store";
import {
  getSodPolicy,
  setSodPolicy
} from "../../src/modules/hr-payroll/application/hr-payroll-sod-policy-store";

const TENANT_A = "a9570000-0000-4000-8000-00000000000a";
const TENANT_B = "a9570000-0000-4000-8000-00000000000b";
const ACTOR_SETTING = "awcms.hr_payroll.actor_user_id";
const TABLES = [
  "awcms_hr_payroll_settings",
  "awcms_hr_compensation",
  "awcms_hr_payroll_periods"
] as const;

/** Pins WHY the database refused, so a test cannot pass on an unrelated failure. */
async function assertRejected(
  promise: Promise<unknown>,
  expected: RegExp
): Promise<void> {
  const error = await assertRejectedByDatabase(promise, String(expected));
  resetDatabaseCircuitBreakerForTests();
  const text = `${error.message} ${String((error as { errno?: unknown }).errno ?? "")}`;
  expect(text).toMatch(expected);
}

/** Runs as the runtime role; `actor` is what the handler would set, or null for nobody. */
function asActor<T>(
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

type Login = { userId: string; profileId: string; identityId: string };

let loginCounter = 0;

async function seedProfile(tenantId: string): Promise<string> {
  loginCounter += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Invented Person ${loginCounter}`})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedLogin(tenantId: string, profileId?: string): Promise<Login> {
  const profile = profileId ?? (await seedProfile(tenantId));
  loginCounter += 1;
  const identity = (await getAdminSql()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile}, ${`person-${loginCounter}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await getAdminSql()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return {
    userId: user[0]!.id,
    profileId: profile,
    identityId: identity[0]!.id
  };
}

async function shareAPrincipal(one: Login, other: Login): Promise<void> {
  loginCounter += 1;
  const principal = (await getAdminSql()`
    INSERT INTO awcms_principals (email_normalized)
    VALUES (${`shared-${loginCounter}@example.com`}) RETURNING id
  `) as { id: string }[];
  await getAdminSql()`
    UPDATE awcms_identities SET principal_id = ${principal[0]!.id}
    WHERE id IN (${one.identityId}, ${other.identityId})
  `;
}

async function seedEmployment(
  tenantId: string,
  values: {
    profileId?: string;
    userId?: string | null;
    hiredOn?: string;
    terminatedOn?: string | null;
  } = {}
): Promise<string> {
  loginCounter += 1;
  const profileId = values.profileId ?? (await seedProfile(tenantId));
  const rows = (await getAdminSql()`
    INSERT INTO awcms_hr_employments
      (tenant_id, profile_id, employee_no, hired_on, terminated_on, tenant_user_id)
    VALUES (${tenantId}, ${profileId}, ${`E-${loginCounter}`},
            ${values.hiredOn ?? "2025-01-01"}::date,
            ${values.terminatedOn ?? null}::date, ${values.userId ?? null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

type Proposal = {
  from?: string;
  amount?: string;
  basis?: string;
  currency?: string;
  reason?: string | null;
};

async function propose(
  tenantId: string,
  actor: string | null,
  employmentId: string,
  values: Proposal = {}
): Promise<string> {
  return asActor(tenantId, actor, async (tx) => {
    const rows = (await tx`
      INSERT INTO awcms_hr_compensation
        (tenant_id, employment_id, effective_from, pay_basis, base_amount,
         currency_code, reason_code)
      VALUES (${tenantId}, ${employmentId}, ${values.from ?? "2099-01-01"}::date,
              ${values.basis ?? "monthly"}, ${values.amount ?? "1234.5678"}::numeric,
              ${values.currency ?? "XTS"}, ${values.reason ?? null})
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

function decide(
  tenantId: string,
  actor: string | null,
  id: string,
  status: "approved" | "rejected"
): Promise<unknown> {
  return asActor(
    tenantId,
    actor,
    async (tx) =>
      await tx`UPDATE awcms_hr_compensation SET status = ${status} WHERE id = ${id} RETURNING id`
  );
}

async function createPeriod(
  tenantId: string,
  actor: string | null,
  key: string,
  from: string,
  to: string,
  payDate = to
): Promise<string> {
  return asActor(tenantId, actor, async (tx) => {
    const rows = (await tx`
      INSERT INTO awcms_hr_payroll_periods
        (tenant_id, period_key, starts_on, ends_on, pay_date)
      VALUES (${tenantId}, ${key}, ${from}::date, ${to}::date, ${payDate}::date)
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

function lockPeriod(tenantId: string, actor: string, id: string) {
  return asActor(
    tenantId,
    actor,
    async (tx) =>
      await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${id} RETURNING id`
  );
}

function voidPeriod(
  tenantId: string,
  actor: string | null,
  id: string,
  reason: string | null = "typed_wrong_dates"
) {
  return asActor(
    tenantId,
    actor,
    async (tx) =>
      await tx`UPDATE awcms_hr_payroll_periods
               SET status = 'voided', void_reason_code = ${reason}
               WHERE id = ${id} RETURNING id`
  );
}

/** The calendar day in a zone, as the application would compute it. */
const dayIn = (timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());

async function setTimeZone(tenantId: string, zone: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenant_settings (tenant_id, timezone)
    VALUES (${tenantId}, ${zone})
    ON CONFLICT (tenant_id) DO UPDATE SET timezone = EXCLUDED.timezone
  `;
}

/** A proposal whose date passed while it waited; nobody can insert one directly. */
async function seedWaitingProposal(
  employmentId: string,
  proposer: string,
  from: string,
  reason: string | null = null
): Promise<string> {
  return await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    const rows = (await tx`
      INSERT INTO awcms_hr_compensation
        (tenant_id, employment_id, version, effective_from, pay_basis,
         base_amount, currency_code, reason_code, proposed_by)
      VALUES (${TENANT_A}, ${employmentId}, 1, ${from}::date, 'monthly', 1,
              'XTS', ${reason}, ${proposer})
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

async function modeOf(tenantId: string): Promise<string> {
  return asActor(tenantId, null, async (tx) => {
    const rows = (await tx`
      SELECT awcms_hr_payroll_sod_mode(${tenantId}::uuid) AS mode
    `) as { mode: string }[];

    return rows[0]!.mode;
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll database invariants (Issue #957)", () => {
  let maker: Login;
  let checker: Login;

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
      VALUES (${TENANT_A}, 'pr-a', 'PR A'), (${TENANT_B}, 'pr-b', 'PR B')
    `;
    maker = await seedLogin(TENANT_A);
    checker = await seedLogin(TENANT_A);
  });

  describe("isolation and privileges", () => {
    test("RLS is ENABLED and FORCED on every table, with USING and WITH CHECK", async () => {
      for (const table of TABLES) {
        const rows = (await getAdminSql()`
          SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                 bool_and(p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL) AS both
          FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
          WHERE c.relname = ${table}
          GROUP BY 1, 2
        `) as { enabled: boolean; forced: boolean; both: boolean }[];

        expect(rows).toEqual([{ enabled: true, forced: true, both: true }]);
      }
    });

    test("the runtime role may add and move rows, never remove them; the worker has nothing", async () => {
      for (const table of TABLES) {
        const rows = (await getAdminSql()`
          SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS may
          FROM information_schema.role_table_grants
          WHERE table_name = ${table} AND grantee IN ('awcms_app', 'awcms_worker', 'PUBLIC')
          GROUP BY grantee
        `) as { grantee: string; may: string }[];

        expect({ table, rows }).toEqual({
          table,
          rows: [{ grantee: "awcms_app", may: "INSERT,SELECT,UPDATE" }]
        });
      }
    });

    test("the worker role cannot read one row", async () => {
      for (const table of TABLES) {
        await assertRejected(
          getWorkerRoleSql().unsafe(`SELECT count(*) FROM ${table}`),
          /permission denied/
        );
      }
    });

    test("a tenant cannot read, move or write another tenant's compensation", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);
      const other = await seedLogin(TENANT_B);

      expect(
        await asActor(
          TENANT_B,
          other.userId,
          async (tx) =>
            (await tx`SELECT id FROM awcms_hr_compensation`) as unknown[]
        )
      ).toHaveLength(0);
      expect(
        (await decide(TENANT_B, other.userId, id, "approved")) as unknown[]
      ).toHaveLength(0);
      await assertRejected(
        asActor(
          TENANT_B,
          other.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_compensation
              (tenant_id, employment_id, effective_from, pay_basis, base_amount, currency_code)
            VALUES (${TENANT_A}, ${employment}, '2099-01-01', 'monthly', 1, 'XTS')
          `
        ),
        /row-level security|not found|actor/i
      );
      // An employment of another tenant cannot be paid by this one.
      await assertRejected(
        propose(TENANT_B, other.userId, employment),
        /employment/
      );
    });
  });

  describe("actor stamps come from the transaction, not from the caller (PS-05)", () => {
    test("the database writes who proposed and who approved", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);
      await decide(TENANT_A, checker.userId, id, "approved");
      const rows = (await getAdminSql()`
        SELECT status, proposed_by, approved_by, rejected_by,
               proposed_at IS NOT NULL AS proposed, approved_at IS NOT NULL AS approved
        FROM awcms_hr_compensation WHERE id = ${id}
      `) as Record<string, unknown>[];

      expect(rows).toEqual([
        {
          status: "approved",
          proposed_by: maker.userId,
          approved_by: checker.userId,
          rejected_by: null,
          proposed: true,
          approved: true
        }
      ]);
    });

    test("without an actor nothing is written, on any table and any step", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);
      const period = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );

      await assertRejected(
        propose(TENANT_A, null, employment, { from: "2099-02-01" }),
        /no actor/
      );
      await assertRejected(decide(TENANT_A, null, id, "approved"), /no actor/);
      await assertRejected(decide(TENANT_A, null, id, "rejected"), /no actor/);
      await assertRejected(
        createPeriod(TENANT_A, null, "2099-02", "2099-02-01", "2099-02-28"),
        /no actor/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          null,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${period}`
        ),
        /no actor/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          null,
          async (tx) =>
            await tx`INSERT INTO awcms_hr_payroll_settings (tenant_id, payroll_sod_mode, reason_code)
                     VALUES (${TENANT_A}, 'relaxed', 'small_team')`
        ),
        /no actor/
      );
    });

    test("an actor of another tenant, or an inactive login, is not an actor", async () => {
      const employment = await seedEmployment(TENANT_A);
      const other = await seedLogin(TENANT_B);

      await assertRejected(
        propose(TENANT_A, other.userId, employment),
        /not an active user/
      );
      await getAdminSql()`
        UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${maker.userId}
      `;
      await assertRejected(
        propose(TENANT_A, maker.userId, employment),
        /not an active user/
      );
    });

    test("a stamp sent by the caller is refused", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);

      await assertRejected(
        asActor(
          TENANT_A,
          maker.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_compensation
              (tenant_id, employment_id, effective_from, pay_basis, base_amount,
               currency_code, proposed_by)
            VALUES (${TENANT_A}, ${employment}, '2099-02-01', 'monthly', 1, 'XTS',
                    ${checker.userId})
          `
        ),
        /stamp/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          maker.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_compensation
                     SET status = 'approved', approved_by = ${checker.userId} WHERE id = ${id}`
        ),
        /stamp/
      );
    });

    test("the setting does not outlive its transaction", async () => {
      const employment = await seedEmployment(TENANT_A);
      await propose(TENANT_A, maker.userId, employment);
      await assertRejected(
        propose(TENANT_A, null, employment, { from: "2099-03-01" }),
        /no actor/
      );
    });
  });

  describe("compensation: maker, checker and payee (PS-01)", () => {
    test("the proposer cannot approve, also not with a second login of the same person", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);

      await assertRejected(
        decide(TENANT_A, maker.userId, id, "approved"),
        /proposed/
      );

      const sameProfile = await seedLogin(TENANT_A, maker.profileId);
      await assertRejected(
        decide(TENANT_A, sameProfile.userId, id, "approved"),
        /proposed/
      );

      const samePrincipal = await seedLogin(TENANT_A);
      await shareAPrincipal(maker, samePrincipal);
      await assertRejected(
        decide(TENANT_A, samePrincipal.userId, id, "approved"),
        /proposed/
      );
    });

    test("a different person approves", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);

      expect(
        (await decide(TENANT_A, checker.userId, id, "approved")) as unknown[]
      ).toHaveLength(1);
    });

    test("nobody proposes, approves or rejects their own pay", async () => {
      const own = await seedEmployment(TENANT_A, {
        profileId: maker.profileId,
        userId: maker.userId
      });
      await assertRejected(
        propose(TENANT_A, maker.userId, own),
        /own compensation/
      );

      const id = await propose(TENANT_A, checker.userId, own);
      await assertRejected(
        decide(TENANT_A, maker.userId, id, "approved"),
        /own compensation/
      );
      await assertRejected(
        decide(TENANT_A, maker.userId, id, "rejected"),
        /own compensation/
      );
    });

    test("a person is recognised without a linked login, by a second login, and by a former link", async () => {
      // The employment has no login at all: the person is known by profile.
      const unlinked = await seedEmployment(TENANT_A, {
        profileId: maker.profileId
      });
      await assertRejected(
        propose(TENANT_A, maker.userId, unlinked),
        /own compensation/
      );

      // Another login of the same principal, with another profile.
      const alias = await seedLogin(TENANT_A);
      await shareAPrincipal(maker, alias);
      await assertRejected(
        propose(TENANT_A, alias.userId, unlinked),
        /own compensation/
      );

      // The login was unlinked a moment ago: that does not make it a stranger.
      const formerly = await seedEmployment(TENANT_A);
      await getAdminSql()`
        UPDATE awcms_hr_employments SET last_tenant_user_id = ${checker.userId}
        WHERE id = ${formerly}
      `;
      await assertRejected(
        propose(TENANT_A, checker.userId, formerly),
        /own compensation/
      );
    });

    test("an employee without any login can still get compensation", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);
      await decide(TENANT_A, checker.userId, id, "approved");
    });
  });

  describe("compensation: facts and states", () => {
    test("a version is born proposed; decided versions never move again", async () => {
      const employment = await seedEmployment(TENANT_A);

      await assertRejected(
        asActor(
          TENANT_A,
          maker.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_compensation
              (tenant_id, employment_id, effective_from, pay_basis, base_amount,
               currency_code, status)
            VALUES (${TENANT_A}, ${employment}, '2099-01-01', 'monthly', 1, 'XTS', 'approved')
          `
        ),
        /born proposed/
      );

      const approved = await propose(TENANT_A, maker.userId, employment);
      await decide(TENANT_A, checker.userId, approved, "approved");
      await assertRejected(
        decide(TENANT_A, checker.userId, approved, "rejected"),
        /not a permitted transition/
      );

      const rejected = await propose(TENANT_A, maker.userId, employment, {
        from: "2099-02-01"
      });
      await decide(TENANT_A, checker.userId, rejected, "rejected");
      await assertRejected(
        decide(TENANT_A, checker.userId, rejected, "approved"),
        /not a permitted transition/
      );
    });

    test("no fact changes, before or together with a decision, not even for the owner role", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment);

      for (const change of [
        "base_amount = 9999",
        "pay_basis = 'daily'",
        "currency_code = 'XXX'",
        "effective_from = '2099-05-01'",
        "reason_code = 'other'",
        "status = 'approved', base_amount = 9999"
      ]) {
        await assertRejected(
          asActor(
            TENANT_A,
            checker.userId,
            async (tx) =>
              await tx.unsafe(
                `UPDATE awcms_hr_compensation SET ${change} WHERE id = '${id}'`
              )
          ),
          /immutable/
        );
      }

      await assertRejected(
        withTenantOrThrow(getOwnerSql(), TENANT_A, async (tx) => {
          await tx`SELECT set_config(${ACTOR_SETTING}, ${checker.userId}, true)`;
          await tx`UPDATE awcms_hr_compensation SET base_amount = 1 WHERE id = ${id}`;
        }),
        /immutable/
      );
    });

    test("amounts are exact, and NaN, infinity, negative and oversized ones are refused", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await propose(TENANT_A, maker.userId, employment, {
        amount: "90071992547.4093"
      });
      const rows = (await getAdminSql()`
        SELECT base_amount::text AS amount FROM awcms_hr_compensation WHERE id = ${id}
      `) as { amount: string }[];
      expect(rows[0]!.amount).toBe("90071992547.4093");

      for (const amount of ["NaN", "-0.0001", "1000000000000"]) {
        await assertRejected(
          propose(TENANT_A, maker.userId, employment, {
            amount,
            from: "2099-06-01"
          }),
          /awcms_hr_compensation_amount_check/
        );
      }
      await assertRejected(
        propose(TENANT_A, maker.userId, employment, {
          amount: "Infinity",
          from: "2099-06-01"
        }),
        /amount_check|overflow/
      );
    });

    test("basis, currency and reason code are closed shapes", async () => {
      const employment = await seedEmployment(TENANT_A);

      await assertRejected(
        propose(TENANT_A, maker.userId, employment, { basis: "weekly" }),
        /pay_basis_check/
      );
      await assertRejected(
        propose(TENANT_A, maker.userId, employment, { currency: "xts" }),
        /currency_check/
      );
      await assertRejected(
        propose(TENANT_A, maker.userId, employment, {
          reason: "Because Someone asked"
        }),
        /reason_check/
      );
    });

    test("one open proposal per date; a later version of the same date corrects an approved one", async () => {
      const employment = await seedEmployment(TENANT_A);
      const first = await propose(TENANT_A, maker.userId, employment);
      await assertRejected(
        propose(TENANT_A, maker.userId, employment, { amount: "2" }),
        /awcms_hr_compensation_open_key|duplicate key/
      );
      await decide(TENANT_A, checker.userId, first, "approved");

      const second = await propose(TENANT_A, maker.userId, employment, {
        amount: "2"
      });
      await decide(TENANT_A, checker.userId, second, "approved");
      const rows = (await getAdminSql()`
        SELECT id FROM awcms_hr_compensation
        WHERE employment_id = ${employment} AND status = 'approved'
        ORDER BY effective_from DESC, version DESC
      `) as { id: string }[];
      expect(rows.map((row) => row.id)).toEqual([second, first]);
    });

    test("versions are numbered per employment, so the order of approval has no tie", async () => {
      const employment = await seedEmployment(TENANT_A);
      const other = await seedEmployment(TENANT_A);
      // One transaction: now() would give all four stamps the same value.
      await asActor(TENANT_A, null, async (tx) => {
        for (const amount of ["1", "2"]) {
          await tx`SELECT set_config(${ACTOR_SETTING}, ${maker.userId}, true)`;
          await tx`
            INSERT INTO awcms_hr_compensation
              (tenant_id, employment_id, effective_from, pay_basis, base_amount,
               currency_code)
            VALUES (${TENANT_A}, ${employment}, '2099-01-01', 'monthly',
                    ${amount}::numeric, 'XTS')`;
          await tx`SELECT set_config(${ACTOR_SETTING}, ${checker.userId}, true)`;
          await tx`
            UPDATE awcms_hr_compensation SET status = 'approved'
            WHERE employment_id = ${employment} AND status = 'proposed'`;
        }
      });
      await propose(TENANT_A, maker.userId, other);
      const rows = (await getAdminSql()`
        SELECT employment_id = ${employment} AS mine, version,
               base_amount::int AS amount,
               approved_at > lag(approved_at) OVER (
                 PARTITION BY employment_id ORDER BY version) AS later,
               proposed_at <= approved_at AS ordered
        FROM awcms_hr_compensation ORDER BY mine DESC, version
      `) as Record<string, unknown>[];

      expect(rows).toEqual([
        { mine: true, version: 1, amount: 1, later: null, ordered: true },
        { mine: true, version: 2, amount: 2, later: true, ordered: true },
        { mine: false, version: 1, amount: 1235, later: null, ordered: null }
      ]);
    });

    test("a version number is never the caller's, and never changes", async () => {
      const employment = await seedEmployment(TENANT_A);

      await assertRejected(
        asActor(
          TENANT_A,
          maker.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_compensation
              (tenant_id, employment_id, version, effective_from, pay_basis,
               base_amount, currency_code)
            VALUES (${TENANT_A}, ${employment}, 7, '2099-01-01', 'monthly', 1, 'XTS')
          `
        ),
        /version number/
      );
      const id = await propose(TENANT_A, maker.userId, employment);
      await assertRejected(
        asActor(
          TENANT_A,
          checker.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_compensation SET version = 9 WHERE id = ${id}`
        ),
        /immutable/
      );
    });

    test("two proposals at the same moment get two numbers", async () => {
      const employment = await seedEmployment(TENANT_A);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inserted: () => void = () => {};
      const isInserted = new Promise<void>((resolve) => {
        inserted = resolve;
      });
      const first = asActor(TENANT_A, maker.userId, async (tx) => {
        await tx`
          INSERT INTO awcms_hr_compensation
            (tenant_id, employment_id, effective_from, pay_basis, base_amount,
             currency_code)
          VALUES (${TENANT_A}, ${employment}, '2099-01-01', 'monthly', 1, 'XTS')`;
        inserted();
        await gate;
      });

      await isInserted;
      const second = propose(TENANT_A, checker.userId, employment, {
        from: "2099-02-01"
      });
      await Bun.sleep(300);
      release();
      await Promise.all([first, second]);
      const rows = (await getAdminSql()`
        SELECT version FROM awcms_hr_compensation ORDER BY effective_from
      `) as { version: number }[];

      expect(rows.map((row) => row.version)).toEqual([1, 2]);
    });

    test("a date that passed while the proposal waited is not approved without a reason", async () => {
      const employment = await seedEmployment(TENANT_A);
      const silent = await seedWaitingProposal(
        employment,
        maker.userId,
        "2025-02-01"
      );
      await assertRejected(
        decide(TENANT_A, checker.userId, silent, "approved"),
        /reason/
      );
      await decide(TENANT_A, checker.userId, silent, "rejected");

      const explained = await seedWaitingProposal(
        await seedEmployment(TENANT_A),
        maker.userId,
        "2025-02-01",
        "late_contract"
      );
      await decide(TENANT_A, checker.userId, explained, "approved");
    });

    test("the past begins at midnight of the tenant, not of UTC", async () => {
      // 26 hours apart: the two zones never share a calendar day.
      const west = "Etc/GMT+12";
      const day = dayIn(west);

      await setTimeZone(TENANT_A, "Pacific/Kiritimati");
      await assertRejected(
        propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
          from: day
        }),
        /reason/
      );
      await setTimeZone(TENANT_A, west);
      await propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
        from: day
      });
      // The settings API stores any text; an unknown zone reads as Jakarta.
      await setTimeZone(TENANT_A, "Nowhere/Invented");
      await propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
        from: dayIn("Asia/Jakarta")
      });
    });

    // The application accepts a zone name in any case. At every hour at least one of
    // the first two zones is on another day than the default zone.
    for (const zone of [
      "Pacific/Kiritimati",
      "Etc/GMT+12",
      "Asia/Makassar"
    ] as const) {
      test(`a zone in lower case is the same zone: ${zone.toLowerCase()}`, async () => {
        await setTimeZone(TENANT_A, zone.toLowerCase());
        const today = dayIn(zone);
        const rows = (await getAdminSql()`
          SELECT awcms_hr_payroll_today(${TENANT_A})::text AS today,
                 (${today}::date - 1)::text AS yesterday`) as {
          today: string;
          yesterday: string;
        }[];

        expect(rows[0]!.today).toBe(today);
        await assertRejected(
          propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
            from: rows[0]!.yesterday
          }),
          /reason/
        );
        await propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
          from: today
        });
      });
    }

    test("a zone that is no name but a POSIX offset does not move the past", async () => {
      // PostgreSQL would read this value as 100 hours behind UTC, which would
      // make dates of the last days look like the future.
      await setTimeZone(TENANT_A, "XYZ+100");
      const yesterday = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Jakarta"
      }).format(Date.now() - 86_400_000);

      await assertRejected(
        propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
          from: yesterday
        }),
        /reason/
      );
      await propose(TENANT_A, maker.userId, await seedEmployment(TENANT_A), {
        from: dayIn("Asia/Jakarta")
      });
    });

    test("a date in the past needs a reason code", async () => {
      const employment = await seedEmployment(TENANT_A);

      await assertRejected(
        propose(TENANT_A, maker.userId, employment, { from: "2025-02-01" }),
        /reason/
      );
      await propose(TENANT_A, maker.userId, employment, {
        from: "2025-02-01",
        reason: "late_contract"
      });
    });

    test("the date lies inside the employment, and a deleted employment gets nothing", async () => {
      const ended = await seedEmployment(TENANT_A, {
        hiredOn: "2099-02-01",
        terminatedOn: "2099-03-31"
      });

      await assertRejected(
        propose(TENANT_A, maker.userId, ended, { from: "2099-01-31" }),
        /employment/
      );
      await assertRejected(
        propose(TENANT_A, maker.userId, ended, { from: "2099-04-01" }),
        /employment/
      );
      const id = await propose(TENANT_A, maker.userId, ended, {
        from: "2099-02-01"
      });
      await getAdminSql()`
        UPDATE awcms_hr_employments SET deleted_at = now() WHERE id = ${ended}
      `;
      await assertRejected(
        decide(TENANT_A, checker.userId, id, "approved"),
        /employment/
      );
      // Clearing the queue stays possible.
      await decide(TENANT_A, checker.userId, id, "rejected");
    });
  });

  describe("periods", () => {
    test("periods do not overlap, a key is used once, and it names the period's month", async () => {
      await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      await assertRejected(
        createPeriod(
          TENANT_A,
          maker.userId,
          "2099-02",
          "2099-01-31",
          "2099-02-27"
        ),
        /awcms_hr_payroll_periods_no_overlap/
      );
      await assertRejected(
        createPeriod(
          TENANT_A,
          maker.userId,
          "2099-01",
          "2099-02-01",
          "2099-02-27"
        ),
        /awcms_hr_payroll_periods_(?:live_key|key_month_check)/
      );
      await assertRejected(
        createPeriod(
          TENANT_A,
          maker.userId,
          "2099-09",
          "2099-02-01",
          "2099-02-27"
        ),
        /key_month_check/
      );
      await assertRejected(
        createPeriod(
          TENANT_A,
          maker.userId,
          "2099-02",
          "2099-02-27",
          "2099-02-01"
        ),
        /range|dates_check/
      );
      // A cut-off period is named after the month it ends in or starts in.
      await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-03",
        "2099-02-21",
        "2099-03-20"
      );
      // Another tenant has its own calendar.
      const other = await seedLogin(TENANT_B);
      await createPeriod(
        TENANT_B,
        other.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
    });

    test("a period is born open, is locked once with a stamp, and never changes or opens again", async () => {
      await assertRejected(
        asActor(
          TENANT_A,
          maker.userId,
          async (tx) =>
            await tx`
            INSERT INTO awcms_hr_payroll_periods
              (tenant_id, period_key, starts_on, ends_on, pay_date, status)
            VALUES (${TENANT_A}, '2099-01', '2099-01-01', '2099-01-31', '2099-01-31', 'locked')
          `
        ),
        /born open/
      );

      const id = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      for (const change of [
        "ends_on = '2099-01-30'",
        "pay_date = '2099-02-05'",
        "status = 'locked', pay_date = '2099-02-05'"
      ]) {
        await assertRejected(
          asActor(
            TENANT_A,
            maker.userId,
            async (tx) =>
              await tx.unsafe(
                `UPDATE awcms_hr_payroll_periods SET ${change} WHERE id = '${id}'`
              )
          ),
          /immutable/
        );
      }

      await lockPeriod(TENANT_A, checker.userId, id);
      const rows = (await getAdminSql()`
        SELECT status, created_by, locked_by, locked_at IS NOT NULL AS stamped
        FROM awcms_hr_payroll_periods WHERE id = ${id}
      `) as Record<string, unknown>[];
      expect(rows).toEqual([
        {
          status: "locked",
          created_by: maker.userId,
          locked_by: checker.userId,
          stamped: true
        }
      ]);
      await assertRejected(
        asActor(
          TENANT_A,
          checker.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_periods SET status = 'open' WHERE id = ${id}`
        ),
        /not a permitted transition/
      );
    });

    test("a mistyped open period is voided with a reason; its month and days are free again", async () => {
      const wrong = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-02-20"
      );

      await assertRejected(voidPeriod(TENANT_A, null, wrong), /no actor/);
      await assertRejected(
        voidPeriod(TENANT_A, checker.userId, wrong, null),
        /lifecycle_check/
      );
      await assertRejected(
        voidPeriod(TENANT_A, checker.userId, wrong, "Wrong end date"),
        /void_reason_check/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          checker.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_periods
                     SET status = 'voided', void_reason_code = 'x',
                         voided_by = ${maker.userId} WHERE id = ${wrong}`
        ),
        /stamp/
      );
      await assertRejected(
        asActor(
          TENANT_A,
          checker.userId,
          async (tx) =>
            await tx`UPDATE awcms_hr_payroll_periods
                     SET status = 'locked', void_reason_code = 'x' WHERE id = ${wrong}`
        ),
        /lifecycle_check/
      );
      await voidPeriod(TENANT_A, checker.userId, wrong);

      for (const [key, from, to] of [
        ["2099-01", "2099-01-01", "2099-01-31"],
        ["2099-02", "2099-02-01", "2099-02-28"]
      ] as const) {
        await createPeriod(TENANT_A, maker.userId, key, from, to);
      }

      const rows = (await getAdminSql()`
        SELECT period_key, status, void_reason_code, voided_by,
               voided_at IS NOT NULL AS stamped, locked_by
        FROM awcms_hr_payroll_periods WHERE id = ${wrong}
      `) as Record<string, unknown>[];
      expect(rows).toEqual([
        {
          period_key: "2099-01",
          status: "voided",
          void_reason_code: "typed_wrong_dates",
          voided_by: checker.userId,
          stamped: true,
          locked_by: null
        }
      ]);
    });

    test("voiding is final and a locked period cannot be voided", async () => {
      const id = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      await voidPeriod(TENANT_A, checker.userId, id);

      for (const change of [
        "status = 'open', void_reason_code = NULL",
        "status = 'locked', void_reason_code = NULL",
        "void_reason_code = 'other'"
      ]) {
        await assertRejected(
          asActor(
            TENANT_A,
            checker.userId,
            async (tx) =>
              await tx.unsafe(
                `UPDATE awcms_hr_payroll_periods SET ${change} WHERE id = '${id}'`
              )
          ),
          /not a permitted transition/
        );
      }

      const locked = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      await lockPeriod(TENANT_A, checker.userId, locked);
      await assertRejected(
        voidPeriod(TENANT_A, checker.userId, locked),
        /not a permitted transition/
      );
    });

    test("a voided period closes no date", async () => {
      const employment = await seedEmployment(TENANT_A);
      const id = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-06",
        "2099-06-01",
        "2099-06-30"
      );
      await voidPeriod(TENANT_A, checker.userId, id);
      const version = await propose(TENANT_A, maker.userId, employment, {
        from: "2099-06-15"
      });
      await decide(TENANT_A, checker.userId, version, "approved");
    });

    test("pay in force in a locked period cannot be proposed or approved afterwards", async () => {
      const employment = await seedEmployment(TENANT_A);
      const pending = await propose(TENANT_A, maker.userId, employment, {
        from: "2099-01-15"
      });
      const january = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      await lockPeriod(TENANT_A, checker.userId, january);

      await assertRejected(
        propose(TENANT_A, maker.userId, employment, { from: "2099-01-31" }),
        /locked period/
      );
      // A date BEFORE the locked period would still be the pay in force in it.
      await assertRejected(
        propose(TENANT_A, maker.userId, employment, { from: "2098-12-01" }),
        /locked period/
      );
      await assertRejected(
        decide(TENANT_A, checker.userId, pending, "approved"),
        /locked period/
      );
      await decide(TENANT_A, checker.userId, pending, "rejected");
      const next = await propose(TENANT_A, maker.userId, employment, {
        from: "2099-02-01"
      });
      await decide(TENANT_A, checker.userId, next, "approved");
    });

    test("a lock that starts during an approval waits for it, and the reverse", async () => {
      const employment = await seedEmployment(TENANT_A);
      const january = await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      const id = await propose(TENANT_A, maker.userId, employment);
      const order: string[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });

      const locking = asActor(TENANT_A, checker.userId, async (tx) => {
        await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${january}`;
        locked();
        await gate;
        order.push("lock commits");
      });
      await isLocked;
      const approving = decide(TENANT_A, checker.userId, id, "approved").then(
        () => "approved",
        (error: Error) => {
          order.push("approval decided");
          return error.message;
        }
      );
      await Bun.sleep(300);
      release();
      await locking;

      expect(await approving).toMatch(/locked period/);
      expect(order).toEqual(["lock commits", "approval decided"]);
      resetDatabaseCircuitBreakerForTests();
    });

    test("a snapshot older than the lock is refused instead of trusted", async () => {
      const employment = await seedEmployment(TENANT_A);

      await assertRejected(
        (async () => {
          await getRuntimeSql().begin(
            "isolation level repeatable read",
            async (tx) => {
              await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
              await tx`SELECT set_config(${ACTOR_SETTING}, ${maker.userId}, true)`;
              await tx`
                INSERT INTO awcms_hr_compensation
                  (tenant_id, employment_id, effective_from, pay_basis, base_amount, currency_code)
                VALUES (${TENANT_A}, ${employment}, '2099-01-01', 'monthly', 1, 'XTS')
              `;
            }
          );
        })(),
        /READ COMMITTED/
      );
    });
  });

  describe("the segregation mode", () => {
    test("a tenant without a row is strict, said by the database", async () => {
      expect(await modeOf(TENANT_A)).toBe("strict");
    });

    test("the row changes it for that tenant only, stamped and with a reason code", async () => {
      await asActor(
        TENANT_A,
        checker.userId,
        async (tx) =>
          await tx`
          INSERT INTO awcms_hr_payroll_settings (tenant_id, payroll_sod_mode, reason_code)
          VALUES (${TENANT_A}, 'relaxed', 'small_team')
        `
      );
      expect(await modeOf(TENANT_A)).toBe("relaxed");
      expect(await modeOf(TENANT_B)).toBe("strict");

      const rows = (await getAdminSql()`
        SELECT updated_by FROM awcms_hr_payroll_settings
      `) as { updated_by: string }[];
      expect(rows).toEqual([{ updated_by: checker.userId }]);

      await asActor(
        TENANT_A,
        maker.userId,
        async (tx) =>
          await tx`
          UPDATE awcms_hr_payroll_settings
          SET payroll_sod_mode = 'strict', reason_code = 'team_grew'
        `
      );
      expect(await modeOf(TENANT_A)).toBe("strict");
    });

    test("no third mode, no missing reason, no free text", async () => {
      for (const [mode, reason, expected] of [
        ["off", "x", /mode_check/],
        ["relaxed", null, /null value|not-null/],
        ["relaxed", "We are small", /reason_check/]
      ] as const) {
        await assertRejected(
          asActor(
            TENANT_A,
            checker.userId,
            async (tx) =>
              await tx`
              INSERT INTO awcms_hr_payroll_settings (tenant_id, payroll_sod_mode, reason_code)
              VALUES (${TENANT_A}, ${mode}, ${reason})
            `
          ),
          expected
        );
      }
    });
  });

  describe("the stores, as the runtime role", () => {
    const run = <T>(tenantId: string, fn: (tx: Bun.SQL) => Promise<T>) =>
      withTenantOrThrow(getRuntimeSql(), tenantId, fn);

    test("they work with the privileges the role has, and stay inside the tenant", async () => {
      const employment = await seedEmployment(TENANT_A);
      const proposed = await run(TENANT_A, (tx) =>
        proposeCompensation(
          tx,
          TENANT_A,
          { actorTenantUserId: maker.userId },
          {
            employmentId: employment,
            effectiveFrom: "2099-01-01",
            payBasis: "monthly",
            baseAmount: "1234.5678",
            currencyCode: "XTS",
            reasonCode: null
          }
        )
      );

      if (proposed.outcome !== "ok") throw new Error(proposed.outcome);

      const id = proposed.compensation.id;
      const decided = await run(TENANT_A, (tx) =>
        decideCompensation(
          tx,
          TENANT_A,
          { actorTenantUserId: checker.userId },
          id,
          "approved"
        )
      );

      expect(decided.outcome).toBe("ok");
      expect(
        (await run(TENANT_A, (tx) => getCompensation(tx, TENANT_A, id)))
          ?.baseAmount
      ).toBe("1234.5678");
      // Asked from tenant B, also when the query itself names tenant A.
      expect(
        await run(TENANT_B, (tx) => getCompensation(tx, TENANT_A, id))
      ).toBeNull();
      expect(
        (await run(TENANT_B, (tx) => listCompensation(tx, TENANT_A, {})))
          .compensation
      ).toEqual([]);
    });

    test("calendar and mode", async () => {
      const actor = { actorTenantUserId: maker.userId };

      expect(
        (
          await run(TENANT_A, (tx) =>
            storePeriod(tx, TENANT_A, actor, {
              periodKey: "2099-01",
              startsOn: "2099-01-01",
              endsOn: "2099-01-31",
              payDate: "2099-01-31"
            })
          )
        ).outcome
      ).toBe("ok");
      expect(
        (await run(TENANT_A, (tx) => listPeriods(tx, TENANT_A))).periods
      ).toHaveLength(1);
      await run(TENANT_A, (tx) =>
        setSodPolicy(
          tx,
          TENANT_A,
          actor,
          { mode: "relaxed", reasonCode: "small_team" },
          async () => true
        )
      );
      expect(
        (await run(TENANT_A, (tx) => getSodPolicy(tx, TENANT_A))).mode
      ).toBe("relaxed");
      expect(
        (await run(TENANT_B, (tx) => getSodPolicy(tx, TENANT_B))).mode
      ).toBe("strict");
    });
  });

  describe("nothing is deleted", () => {
    test("a DELETE and a TRUNCATE are refused for the owner of the tables as well", async () => {
      const employment = await seedEmployment(TENANT_A);
      await propose(TENANT_A, maker.userId, employment);
      await createPeriod(
        TENANT_A,
        maker.userId,
        "2099-01",
        "2099-01-01",
        "2099-01-31"
      );
      await asActor(
        TENANT_A,
        checker.userId,
        async (tx) =>
          await tx`
          INSERT INTO awcms_hr_payroll_settings (tenant_id, payroll_sod_mode, reason_code)
          VALUES (${TENANT_A}, 'relaxed', 'small_team')
        `
      );

      for (const table of TABLES) {
        await assertRejected(
          asActor(
            TENANT_A,
            maker.userId,
            async (tx) => await tx.unsafe(`DELETE FROM ${table}`)
          ),
          /permission denied/
        );
        await assertRejected(
          withTenantOrThrow(
            getOwnerSql(),
            TENANT_A,
            async (tx) => await tx.unsafe(`DELETE FROM ${table}`)
          ),
          /never deleted/
        );
        await assertRejected(
          withTenantOrThrow(
            getOwnerSql(),
            TENANT_A,
            async (tx) => await tx.unsafe(`TRUNCATE ${table} CASCADE`)
          ),
          /never deleted/
        );
      }
    });
  });
});
