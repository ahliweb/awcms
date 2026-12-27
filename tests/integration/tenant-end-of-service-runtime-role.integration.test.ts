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
    await asPlatform((tx) => restoreTenant(tx, TARGET, "mistake", ACTOR));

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
  });
});
