/**
 * Retention of the test-send recipient allowlist (Issue #1829, `sql/735`,
 * owner decision of 2026-12-09) against a real PostgreSQL: purge by age at 180
 * days from `created_at`, with a 30-day DATABASE floor.
 *
 * The scheduled path runs AS `awcms_worker` (a real login, not `SET ROLE` from a
 * superuser), because the point of the migration is what that role cannot do:
 *   - the age the floor rests on (`created_at`) is not a column it can write
 *     (no INSERT, no UPDATE);
 *   - its DELETE is bounded per row by a RESTRICTIVE policy, and by a trigger
 *     where the policy is gone.
 * The request role (`awcms_app`, also a real login) must keep removing a row of
 * ANY age: that is the management route, and it is not the floor's business.
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the purge cut-off is computed on the application clock but
 * the floor compares with the database's `now()`, so boundaries are probed with
 * a day of margin either side (179/181, 29/31).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
  appRoleActivated,
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { purgeEmailQueue } from "../../src/modules/email/application/email-queue-purge";
import { roleWhenNotWorker } from "../../scripts/email-queue-purge";

const TENANT_A = "a1829a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1829a00-0000-4000-8000-00000000000b";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };
const held: LegalHoldGuardPort = { isDescriptorHeld: async () => true };
const suite = integrationEnabled ? describe : describe.skip;

/** Seeded by the superuser with the age on the DATABASE clock. */
async function seed(
  tenantId: string,
  label: string,
  ageDays: number
): Promise<string> {
  const id = crypto.randomUUID();

  await getAdminSql()`
    INSERT INTO awcms_email_test_recipients
      (id, tenant_id, recipient_hash, recipient_masked, created_at)
    VALUES (${id}, ${tenantId}, ${label}, 'p***@probe.example',
            now() - make_interval(days => ${ageDays}::int))
  `;

  return id;
}

async function ids(tenantId: string): Promise<Set<string>> {
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_email_test_recipients WHERE tenant_id = ${tenantId}
  `) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

async function expectRefused(
  promise: Promise<unknown>,
  what: string,
  match: string
): Promise<void> {
  let error: Error;

  try {
    error = await assertRejected(promise, what);
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(error.message, what).toContain(match);
}

suite("email test-recipient allowlist retention (#1829)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES
        (${TENANT_A}, 'tenant-a-1829', 'Tenant A', 'active'),
        (${TENANT_B}, 'tenant-b-1829', 'Tenant B', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
  });

  test("the purge, run as the real worker, removes only rows past 180 days and only for its tenant", async () => {
    if (!workerRoleActivated) return;

    const young = await seed(TENANT_A, "h-young", 10);
    const nearly = await seed(TENANT_A, "h-179", 179);
    const old = await seed(TENANT_A, "h-181", 181);
    const ancient = await seed(TENANT_A, "h-400", 400);
    const foreignOld = await seed(TENANT_B, "h-foreign", 400);

    const result = await purgeEmailQueue(
      getWorkerRoleSql(),
      TENANT_A,
      noHold,
      {}
    );

    expect(result.purgedTestRecipients).toBe(2);
    expect(await ids(TENANT_A)).toEqual(new Set([young, nearly]));
    expect(await ids(TENANT_A)).not.toContain(old);
    expect(await ids(TENANT_A)).not.toContain(ancient);
    // Another tenant's row is neither visible nor deleted from this tenant's run.
    expect(await ids(TENANT_B)).toEqual(new Set([foreignOld]));
  });

  test("a legal hold on email.test_recipients stops the step", async () => {
    if (!workerRoleActivated) return;

    const old = await seed(TENANT_A, "h-held", 400);
    const result = await purgeEmailQueue(
      getWorkerRoleSql(),
      TENANT_A,
      held,
      {}
    );

    expect(result.purgedTestRecipients).toBe(0);
    expect(await ids(TENANT_A)).toEqual(new Set([old]));
  });

  test("a batch smaller than the backlog is drained over passes (no row starves behind the limit)", async () => {
    if (!workerRoleActivated) return;

    for (let n = 0; n < 5; n += 1) await seed(TENANT_A, `h-b${n}`, 300 + n);

    let total = 0;

    for (let pass = 0; pass < 10; pass += 1) {
      const result = await purgeEmailQueue(
        getWorkerRoleSql(),
        TENANT_A,
        noHold,
        { batchLimit: 2 }
      );

      total += result.purgedTestRecipients;
      if (result.purgedTestRecipients === 0) break;
    }

    expect(total).toBe(5);
    expect((await ids(TENANT_A)).size).toBe(0);
  });

  test("THE FLOOR: whatever the job asks for, the worker cannot delete a row younger than 30 days", async () => {
    if (!workerRoleActivated) return;

    const worker = getWorkerRoleSql();
    const d10 = await seed(TENANT_A, "h-d10", 10);
    const d29 = await seed(TENANT_A, "h-d29", 29);
    const d31 = await seed(TENANT_A, "h-d31", 31);

    // A hostile or mistaken caller: no cut-off at all, every row of the tenant.
    const deleted = (await withTenantOrThrow(
      worker,
      TENANT_A,
      (tx) => tx`
        DELETE FROM awcms_email_test_recipients
        WHERE tenant_id = ${TENANT_A} RETURNING id`
    )) as { id: string }[];

    expect(deleted.map((row) => row.id)).toEqual([d31]);
    expect(await ids(TENANT_A)).toEqual(new Set([d10, d29]));
  });

  test("the worker holds no INSERT and no UPDATE, so it cannot move the clock its floor rests on", async () => {
    if (!workerRoleActivated) return;

    const worker = getWorkerRoleSql();
    const row = await seed(TENANT_A, "h-upd", 10);

    await expectRefused(
      withTenantOrThrow(
        worker,
        TENANT_A,
        (tx) => tx`
          UPDATE awcms_email_test_recipients
          SET created_at = now() - interval '999 days' WHERE id = ${row}`
      ),
      "a back-dating UPDATE by the worker",
      "permission denied"
    );
    await expectRefused(
      withTenantOrThrow(
        worker,
        TENANT_A,
        (tx) => tx`
          INSERT INTO awcms_email_test_recipients
            (tenant_id, recipient_hash, recipient_masked, created_at)
          VALUES (${TENANT_A}, 'h-w-ins', 'p***@probe.example',
                  now() - interval '999 days')`
      ),
      "a back-dated INSERT by the worker",
      "permission denied"
    );
    expect(await ids(TENANT_A)).toEqual(new Set([row]));
  });

  test("the request role still removes a row of ANY age through the management path", async () => {
    if (!appRoleActivated) return;

    const app = getAppRoleSql();
    const fresh = await seed(TENANT_A, "h-app-fresh", 1);
    const deleted = (await withTenantOrThrow(
      app,
      TENANT_A,
      (tx) => tx`
        DELETE FROM awcms_email_test_recipients
        WHERE tenant_id = ${TENANT_A} AND id = ${fresh} RETURNING id`
    )) as { id: string }[];

    expect(deleted).toHaveLength(1);
    expect((await ids(TENANT_A)).size).toBe(0);
  });

  test("a MEMBER of the worker role is held to the 30-day floor, and a superuser keeps its maintenance path (#1909 LOW-1)", async () => {
    const admin = getAdminSql();
    const member = `ret1829_member_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const young = await seed(TENANT_A, "h-member-young", 10);
    const old = await seed(TENANT_A, "h-member-old", 100);

    await admin.unsafe(`CREATE ROLE ${member} NOLOGIN`);

    try {
      await admin.unsafe(`GRANT awcms_worker TO ${member}`);

      const deleted = (await admin.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
        await tx.unsafe(`SET LOCAL ROLE ${member}`);

        return tx`
          DELETE FROM awcms_email_test_recipients
          WHERE tenant_id = ${TENANT_A} RETURNING id`;
      })) as { id: string }[];

      expect(deleted.map((row) => row.id)).toEqual([old]);
      expect(await ids(TENANT_A)).toEqual(new Set([young]));
      // A superuser (cleanup, restore, a maintenance session) is not the worker.
      await admin`DELETE FROM awcms_email_test_recipients WHERE id = ${young}`;
      expect((await ids(TENANT_A)).size).toBe(0);
    } finally {
      await admin.unsafe(`DROP ROLE IF EXISTS ${member}`);
    }
  });

  test("the purge job says when it is NOT running as the worker role (#1909 LOW-2)", async () => {
    // Superuser and application role: not the worker, named by role only.
    expect(await roleWhenNotWorker(getAdminSql())).not.toBeNull();

    if (appRoleActivated) {
      expect(await roleWhenNotWorker(getAppRoleSql())).toBe("awcms_app");
    }
    if (workerRoleActivated) {
      expect(await roleWhenNotWorker(getWorkerRoleSql())).toBeNull();
    }
  });

  test("a created_at in the future is clamped to the database clock; an earlier one is kept", async () => {
    const rows = (await getAdminSql()`
      INSERT INTO awcms_email_test_recipients
        (tenant_id, recipient_hash, recipient_masked, created_at)
      VALUES
        (${TENANT_A}, 'h-future', 'p***@probe.example', now() + interval '400 days'),
        (${TENANT_A}, 'h-past', 'p***@probe.example', now() - interval '45 days')
      RETURNING recipient_hash,
                created_at <= now() AS not_ahead,
                created_at < now() - interval '44 days' AS kept_past
    `) as { recipient_hash: string; not_ahead: boolean; kept_past: boolean }[];
    const byHash = new Map(rows.map((row) => [row.recipient_hash, row]));

    expect(byHash.get("h-future")!.not_ahead).toBe(true);
    expect(byHash.get("h-past")!.kept_past).toBe(true);
  });
});
