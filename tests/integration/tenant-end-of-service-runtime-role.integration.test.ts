/**
 * The tenant lifecycle writes as `awcms_app` (Issues #1698, #429): the platform
 * tenant's transaction writes a row, a transition and an audit event that
 * belong to ANOTHER tenant, under FORCE ROW LEVEL SECURITY. A superuser
 * connection would pass whatever the policies say.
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
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  endTenantService,
  restoreTenant,
  suspendTenant
} from "../../src/modules/tenant-admin/application/tenant-lifecycle";

const PLATFORM = "a1698000-0000-4000-8000-00000000000a";
const TARGET = "a1698000-0000-4000-8000-00000000000b";
const ACTOR = {
  tenantUserId: "a1698000-0000-4000-8000-0000000000cc",
  tenantId: PLATFORM
};

const suite = integrationEnabled ? describe : describe.skip;

suite("tenant lifecycle writes as the runtime role", () => {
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
      VALUES (${PLATFORM}, 'eos-platform', 'P'), (${TARGET}, 'eos-target', 'T')
    `;
  });

  const asPlatform = <T>(work: (tx: Bun.SQL) => Promise<T>) =>
    withTenantOrThrow(getRuntimeSql(), PLATFORM, async (tx) => {
      const result = await work(tx);
      // The caller's tenant context must survive: its own rows are written
      // after this.
      const rows = (await tx`
        SELECT current_setting('app.current_tenant_id') AS tenant
      `) as { tenant: string }[];
      expect(rows[0]!.tenant).toBe(PLATFORM);

      return result;
    });

  test("suspend, end and restore write the other tenant's trail", async () => {
    expect(appRoleActivated).toBe(true);

    await asPlatform((tx) =>
      suspendTenant(tx, TARGET, "unpaid", ACTOR, PLATFORM)
    );
    const ended = await asPlatform((tx) =>
      endTenantService(tx, TARGET, "contract ended", ACTOR, PLATFORM)
    );
    expect(ended).toMatchObject({ outcome: "changed" });
    await asPlatform((tx) =>
      restoreTenant(tx, TARGET, "mistake", ACTOR, async () => true)
    );

    const trail = (await getAdminSql()`
      SELECT to_status FROM awcms_tenant_status_transitions
      WHERE tenant_id = ${TARGET} ORDER BY created_at
    `) as { to_status: string }[];
    expect(trail.map((entry) => entry.to_status)).toEqual([
      "suspended",
      "inactive",
      "active"
    ]);
    const audits = (await getAdminSql()`
      SELECT count(*)::int AS count FROM awcms_audit_events
      WHERE tenant_id = ${TARGET}
    `) as { count: number }[];
    expect(audits[0]!.count).toBe(3);
    // The acting tenant's copy: same actions, no free-text reason.
    const own = (await getAdminSql()`
      SELECT resource_id, attributes ? 'reason' AS reason, actor_tenant_id
      FROM awcms_audit_events WHERE tenant_id = ${PLATFORM}
    `) as { resource_id: string; reason: boolean; actor_tenant_id: null }[];
    expect([...own]).toEqual(
      Array.from({ length: 3 }, () => ({
        resource_id: TARGET,
        reason: false,
        actor_tenant_id: null
      }))
    );
    const theirs = (await getAdminSql()`
      SELECT DISTINCT actor_tenant_id FROM awcms_audit_events
      WHERE tenant_id = ${TARGET}
    `) as { actor_tenant_id: string }[];
    expect([...theirs]).toEqual([{ actor_tenant_id: PLATFORM }]);
  });

  const end = () =>
    asPlatform((tx) =>
      endTenantService(tx, TARGET, "contract ended", ACTOR, PLATFORM)
    );

  const transitionCount = async () =>
    (
      (await getAdminSql()`
        SELECT count(*)::int AS count FROM awcms_tenant_status_transitions
        WHERE tenant_id = ${TARGET}
      `) as { count: number }[]
    )[0]!.count;

  test("two ends at once: one changes the tenant, the other sees it done", async () => {
    const results = await Promise.all([end(), end()]);

    expect(results.map((result) => result.outcome).sort()).toEqual([
      "changed",
      "unchanged"
    ]);
    expect(await transitionCount()).toBe(1);
  });

  test("an open write that references the tenant does not block it", async () => {
    const writer = await getAdminSql().reserve();

    try {
      await writer`BEGIN`;
      // The lock the foreign key check of any row of the tenant takes.
      await writer`
        SELECT 1 FROM awcms_tenants WHERE id = ${TARGET} FOR KEY SHARE
      `;
      const ended = await asPlatform(async (tx) => {
        await tx`SET LOCAL lock_timeout = '2s'`;

        return endTenantService(tx, TARGET, "ended", ACTOR, PLATFORM);
      });
      expect(ended.outcome).toBe("changed");
    } finally {
      await writer`ROLLBACK`;
      writer.release();
    }
  });

  test("a failure under the target's context rolls everything back", async () => {
    await assertRejected(
      asPlatform((tx) =>
        endTenantService(
          tx,
          TARGET,
          "ended",
          { ...ACTOR, tenantUserId: "not-a-uuid" },
          PLATFORM
        )
      ),
      "a transition by an actor id that is not a uuid"
    );

    const rows = (await getAdminSql()`
      SELECT status, service_ended_at FROM awcms_tenants WHERE id = ${TARGET}
    `) as { status: string; service_ended_at: Date | null }[];
    expect([...rows]).toEqual([{ status: "active", service_ended_at: null }]);
    expect(await transitionCount()).toBe(0);
    // And the connection is clean for the next caller.
    expect((await end()).outcome).toBe("changed");
  });

  test("an inactive tenant without a date gets one, with no false transition", async () => {
    await getAdminSql()`
      UPDATE awcms_tenants SET status = 'inactive' WHERE id = ${TARGET}
    `;

    expect((await end()).outcome).toBe("changed");

    expect(await transitionCount()).toBe(0);
    const audits = (await getAdminSql()`
      SELECT tenant_id FROM awcms_audit_events
      WHERE action = 'tenant_admin.tenant.service_ended'
    `) as { tenant_id: string }[];
    expect(audits.map((entry) => entry.tenant_id).sort()).toEqual([
      PLATFORM,
      TARGET
    ]);
  });
});
