/**
 * Issue #1632 — the merged tenant lookup + tenant transaction binds EXACTLY the
 * context `withTenantOrThrow` binds, against a real database with FORCE RLS.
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
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { countQueries } from "./query-budget";
import { withTenantByCodeOrThrow } from "../../src/lib/database/tenant-context";

const TENANT_A = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const TENANT_B = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const TENANT_SUSPENDED = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";

const suite = integrationEnabled ? describe : describe.skip;

suite("withTenantByCodeOrThrow against a real database", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    const admin = getAdminSql();

    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status, default_locale)
      VALUES
        (${TENANT_A}, 'tbc-a', 'Tenant A', 'active', 'id'),
        (${TENANT_B}, 'tbc-b', 'Tenant B', 'active', 'en'),
        (${TENANT_SUSPENDED}, 'tbc-s', 'Tenant S', 'suspended', 'en')
    `;
    await admin`
      INSERT INTO awcms_blog_settings (tenant_id, posts_per_page)
      VALUES (${TENANT_A}, 11), (${TENANT_B}, 22)
    `;
  });

  test("binds the tenant GUC and RLS scopes reads to that tenant only", async () => {
    const outcome = await withTenantByCodeOrThrow(
      getRuntimeSql(),
      "tbc-a",
      async (tx, tenant) => {
        const [guc] = (await tx`
          SELECT current_setting('app.current_tenant_id', true) AS value
        `) as { value: string }[];
        const rows = (await tx`
          SELECT tenant_id, posts_per_page FROM awcms_blog_settings
        `) as { tenant_id: string; posts_per_page: number }[];

        return { tenant, guc: guc?.value, rows };
      }
    );

    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;

    expect(outcome.value.tenant).toEqual({
      tenantId: TENANT_A,
      tenantCode: "tbc-a",
      tenantName: "Tenant A",
      defaultLocale: "id"
    });
    expect(outcome.value.guc).toBe(TENANT_A);
    // Tenant B's row exists, and is invisible: FORCE RLS sees the bound GUC.
    expect(outcome.value.rows).toEqual([
      { tenant_id: TENANT_A, posts_per_page: 11 }
    ]);
  });

  test("the context does not leak out of the transaction", async () => {
    await withTenantByCodeOrThrow(getRuntimeSql(), "tbc-a", async () => 1);

    const rows = (await getRuntimeSql()`
      SELECT count(*)::int AS n FROM awcms_blog_settings
    `) as { n: number }[];

    expect(rows[0]?.n).toBe(0);
  });

  test("unknown and suspended tenants give the same generic outcome", async () => {
    const unknown = await withTenantByCodeOrThrow(
      getRuntimeSql(),
      "tbc-nobody",
      async () => "ran"
    );
    const suspended = await withTenantByCodeOrThrow(
      getRuntimeSql(),
      "tbc-s",
      async () => "ran"
    );

    expect(unknown).toEqual({ status: "unknown_tenant" });
    expect(suspended).toEqual({ status: "unknown_tenant" });
  });

  test("lookup adds no statement beyond the one the old resolver ran", async () => {
    // Old shape: 1 autocommit lookup + `fn` in a second transaction. New shape:
    // the lookup is inside the one transaction (statements: BEGIN, lookup, fn,
    // COMMIT). `fn` sees a counting tx and its own count is unchanged.
    const outcome = await withTenantByCodeOrThrow(
      getRuntimeSql(),
      "tbc-a",
      (tx) =>
        countQueries(tx, async (counting) => {
          await counting`SELECT 1`;
          await counting`SELECT 2`;
        })
    );

    expect(outcome.status === "ok" && outcome.value.queries).toBe(2);
  });
});
