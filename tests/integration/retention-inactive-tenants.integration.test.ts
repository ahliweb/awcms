/**
 * Retention reaches suspended and inactive tenants (Issue #1939, epic #1397;
 * owner decision of 10 December 2026) against a real PostgreSQL.
 *
 * Before the fix the audit-log sweep enumerated `status = 'active'` tenants
 * only, so a suspended or inactive tenant's over-retention events stayed
 * forever. The scheduled path runs AS `awcms_worker` (a real login), and every
 * age is written with the DATABASE clock.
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
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { runAuditLogPurge } from "../../scripts/audit-log-purge";
import { fetchRetentionTenants } from "../../src/lib/jobs/batching";
import { createLegalHold } from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const TENANT_ACTIVE = "a1939a00-0000-4000-8000-00000000000a";
const TENANT_SUSPENDED = "a1939a00-0000-4000-8000-00000000000c";
const TENANT_INACTIVE = "a1939a00-0000-4000-8000-00000000000d";
const ACTOR = "a1939a00-0000-4000-8000-0000000000cc";
const ALL = [TENANT_ACTIVE, TENANT_SUSPENDED, TENANT_INACTIVE];
const RETENTION_DAYS = 730;

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_ACTIVE}, 'tenant-a-1939', 'Tenant A', 'active'),
      (${TENANT_SUSPENDED}, 'tenant-s-1939', 'Tenant S', 'suspended'),
      (${TENANT_INACTIVE}, 'tenant-i-1939', 'Tenant I', 'inactive')
    ON CONFLICT (id) DO NOTHING
  `;
}

/** Seeded by the superuser (bypasses RLS), aged on the database clock. */
async function seedAuditEvent(
  tenantId: string,
  message: string,
  ageDays: number
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_audit_events
      (tenant_id, module_key, action, resource_type, severity, message, created_at)
    VALUES
      (${tenantId}, 'test', 'create', 'thing', 'info', ${message},
       now() - make_interval(days => ${ageDays}::int))
  `;
}

async function messages(tenantId: string): Promise<string[]> {
  const rows = (await getAdminSql()`
    SELECT message FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND module_key = 'test'
    ORDER BY message
  `) as { message: string }[];

  return rows.map((row) => row.message);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("retention reaches non-active tenants (integration, Issue #1939)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await seedTenants();
  });

  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      if (!workerRoleActivated) {
        console.warn(`SKIPPED (awcms_worker is not activated): ${name}`);

        return;
      }

      await body();
    });
  }

  test("fetchRetentionTenants returns every tenant, whatever its status", async () => {
    const ids = (await fetchRetentionTenants(getAdminSql())).map(
      (tenant) => tenant.id
    );

    for (const tenantId of ALL) {
      expect(ids).toContain(tenantId);
    }
  });

  workerTest(
    "the audit-log sweep deletes over-retention events of suspended and inactive tenants",
    async () => {
      for (const tenantId of ALL) {
        await seedAuditEvent(tenantId, "old", RETENTION_DAYS + 30);
        await seedAuditEvent(tenantId, "young", 30);
      }

      const result = await runAuditLogPurge(
        getWorkerRoleSql(),
        { dryRun: false, correlationId: "corr-1939" },
        { retentionDays: RETENTION_DAYS }
      );

      expect(result.failedTenants).toEqual([]);

      for (const tenantId of ALL) {
        // The over-retention row is gone; the one inside the window stays.
        expect(await messages(tenantId), tenantId).toEqual(["young"]);
      }
    }
  );

  workerTest(
    "a legal hold still protects a non-active tenant's over-retention events",
    async () => {
      await seedAuditEvent(TENANT_SUSPENDED, "old", RETENTION_DAYS + 30);
      await seedAuditEvent(TENANT_INACTIVE, "old", RETENTION_DAYS + 30);

      await withTenantOrThrow(getRuntimeSql(), TENANT_SUSPENDED, (tx) =>
        createLegalHold(tx, TENANT_SUSPENDED, ACTOR, {
          descriptorKey: null,
          scopeDescription: "Preserve data for an ongoing legal matter.",
          reason: "Litigation hold opened 2026-12 - do not purge.",
          authorityReference: "Court order 2026-12-CV-001",
          endsAt: null
        })
      );

      await runAuditLogPurge(
        getWorkerRoleSql(),
        { dryRun: false, correlationId: "corr-1939-hold" },
        { retentionDays: RETENTION_DAYS }
      );

      expect(await messages(TENANT_SUSPENDED)).toEqual(["old"]);
      expect(await messages(TENANT_INACTIVE)).toEqual([]);
    }
  );
});
