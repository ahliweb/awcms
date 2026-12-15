/**
 * `awcms_app` may UPDATE only nine columns of `awcms_tenants` (Issue #1996,
 * `sql/1001`; follow-up of `sql/021`).
 *
 * `awcms_tenants` is the RLS-free tenant root (ADR-0003), so before `sql/1001`
 * the only fence between an injection on an `awcms_app` path and another
 * tenant's `status`, `tenant_code` or name was the `WHERE` clause in code. This
 * test connects as the REAL `awcms_app` login and proves both halves of the
 * grant against a real PostgreSQL:
 *
 *   - the writers the code really has still work: the tenant-settings screen
 *     (`updateTenantSettings`) and the status columns the lifecycle endpoints
 *     (`suspend`/`restore`) write;
 *   - a column outside the list is refused with SQLSTATE 42501, and so is a
 *     column added by a later migration until it is granted on purpose.
 *
 * The role assertions skip, loudly, when `awcms_app` is not activated, exactly
 * like `db-role-separation.integration.test.ts`. Skipped entirely unless
 * `DATABASE_URL` is set (harness.ts, Gating).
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
  APP_ROLE_NAME,
  appRoleActivated,
  getAdminSql,
  getAppRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { updateTenantSettings } from "../../src/modules/tenant-admin/application/tenant-settings-directory";
import { GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS } from "../../scripts/security-readiness";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_TENANT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACTOR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const INSUFFICIENT_PRIVILEGE = "42501";

async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String(
      (error as { errno?: unknown }).errno ??
        (error as { code?: unknown }).code ??
        "error"
    );
  }
}

const suite = integrationEnabled ? describe : describe.skip;

suite("awcms_app column-level UPDATE on awcms_tenants (Issue #1996)", () => {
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
      VALUES (${TENANT}, 'colgrant-a', 'Column Grant A'),
             (${OTHER_TENANT}, 'colgrant-b', 'Column Grant B')
    `;
  });

  function skipUnlessAppRole(): boolean {
    if (appRoleActivated) return false;

    console.warn(`[skip] role "${APP_ROLE_NAME}" is not activated.`);

    return true;
  }

  test("the catalog says UPDATE is column-level only, on exactly the reviewed columns", async () => {
    if (skipUnlessAppRole()) return;

    const tableWide = (await getAdminSql()`
      SELECT has_table_privilege(${APP_ROLE_NAME}, 'awcms_tenants', 'UPDATE') AS held
    `) as { held: boolean }[];

    expect(tableWide[0]?.held).toBe(false);

    const rows = (await getAdminSql()`
      SELECT a.attname
      FROM pg_attribute a
      WHERE a.attrelid = 'awcms_tenants'::regclass
        AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege(${APP_ROLE_NAME}, a.attrelid, a.attnum, 'UPDATE')
      ORDER BY a.attname
    `) as { attname: string }[];

    expect(rows.map((row) => row.attname)).toEqual(
      [...GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS.awcms_tenants!].sort()
    );
  });

  test("the tenant-settings writer still works as awcms_app", async () => {
    if (skipUnlessAppRole()) return;

    // The route runs this inside a tenant transaction; the closing read of the
    // settings view needs that context even though `awcms_tenants` has no RLS.
    await withTenantOrThrow(getAppRoleSql(), TENANT, async (tx) => {
      await updateTenantSettings(tx, TENANT, ACTOR, {
        tenantName: "Renamed",
        legalName: "Renamed Legal Ltd",
        defaultLocale: "en",
        defaultTheme: "dark"
      });
    });

    const rows = (await getAdminSql()`
      SELECT tenant_name, legal_name, default_locale, default_theme, updated_by
      FROM awcms_tenants WHERE id = ${TENANT}
    `) as Record<string, string>[];

    expect(rows[0]).toMatchObject({
      tenant_name: "Renamed",
      legal_name: "Renamed Legal Ltd",
      default_locale: "en",
      default_theme: "dark",
      updated_by: ACTOR
    });
  });

  test("the lifecycle columns (status, suspended_at, suspension_reason) are still writable as awcms_app", async () => {
    if (skipUnlessAppRole()) return;

    const app = getAppRoleSql();

    await app`
      UPDATE awcms_tenants
      SET status = 'suspended', suspended_at = now(),
          suspension_reason = 'non-payment', updated_at = now()
      WHERE id = ${TENANT}
    `;
    await app`
      UPDATE awcms_tenants
      SET status = 'active', suspended_at = NULL, suspension_reason = NULL,
          updated_at = now()
      WHERE id = ${TENANT}
    `;

    const rows = (await getAdminSql()`
      SELECT status, suspended_at FROM awcms_tenants WHERE id = ${TENANT}
    `) as { status: string; suspended_at: Date | null }[];

    expect(rows[0]?.status).toBe("active");
    expect(rows[0]?.suspended_at).toBeNull();
  });

  test("a column outside the list is refused with 42501 and the row is unchanged", async () => {
    if (skipUnlessAppRole()) return;

    const app = getAppRoleSql();

    // `tenant_code` is what every public URL and host lookup resolves, and the
    // one a request-path bug must never be able to repoint.
    expect(
      await sqlState(
        () =>
          app`UPDATE awcms_tenants SET tenant_code = 'hijacked' WHERE id = ${OTHER_TENANT}`
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await sqlState(
        () =>
          app`UPDATE awcms_tenants SET created_by = ${ACTOR} WHERE id = ${OTHER_TENANT}`
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await sqlState(
        () =>
          app`UPDATE awcms_tenants SET created_at = now() WHERE id = ${OTHER_TENANT}`
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // A mixed statement is refused as a whole: one allowed column does not
    // launder a forbidden one.
    expect(
      await sqlState(
        () =>
          app`UPDATE awcms_tenants SET tenant_name = 'x', tenant_code = 'y' WHERE id = ${OTHER_TENANT}`
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);

    const rows = (await getAdminSql()`
      SELECT tenant_code, tenant_name FROM awcms_tenants WHERE id = ${OTHER_TENANT}
    `) as { tenant_code: string; tenant_name: string }[];

    expect(rows[0]).toEqual({
      tenant_code: "colgrant-b",
      tenant_name: "Column Grant B"
    });
  });

  test("DELETE stays refused and SELECT stays granted (sql/021 untouched)", async () => {
    if (skipUnlessAppRole()) return;

    const app = getAppRoleSql();

    expect(
      await sqlState(() => app`DELETE FROM awcms_tenants WHERE id = ${TENANT}`)
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      (await app`SELECT id FROM awcms_tenants WHERE id = ${TENANT}`).length
    ).toBe(1);
  });
});
