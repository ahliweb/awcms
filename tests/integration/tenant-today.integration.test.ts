/**
 * Today's date in the tenant's own time zone (Issue #2290), read with the role
 * and the row-level security of the app. Skipped unless `DATABASE_URL` is set
 * (harness.ts, Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { fetchTenantToday } from "../../src/modules/tenant-admin/application/tenant-settings-directory";

const JAKARTA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NEW_YORK = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOT_A_ZONE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NO_SETTINGS = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const suite = integrationEnabled ? describe : describe.skip;

suite("fetchTenantToday", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    await resetDatabase();

    const sql = getAdminSql();
    await sql`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${JAKARTA}, 'today-a', 'Today A'),
             (${NEW_YORK}, 'today-b', 'Today B'),
             (${NOT_A_ZONE}, 'today-c', 'Today C'),
             (${NO_SETTINGS}, 'today-d', 'Today D')
    `;
    await sql`
      INSERT INTO awcms_tenant_settings (tenant_id, timezone)
      VALUES (${JAKARTA}, 'Asia/Jakarta'),
             (${NEW_YORK}, 'America/New_York'),
             (${NOT_A_ZONE}, 'Jakarta time')
    `;
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test.each([
    ["05:00 in Jakarta", JAKARTA, "2026-12-23T22:00:00Z", "2026-12-24"],
    ["20:00 in New York", NEW_YORK, "2026-12-25T01:00:00Z", "2026-12-24"],
    // The settings API stores any text, so a stored zone may not exist.
    ["an unknown zone", NOT_A_ZONE, "2026-12-23T22:00:00Z", "2026-12-24"],
    ["no settings yet", NO_SETTINGS, "2026-12-23T22:00:00Z", "2026-12-24"]
  ])("%s", async (_name, tenant, now, date) => {
    const today = await withTenantOrThrow(getRuntimeSql(), tenant, (tx) =>
      fetchTenantToday(tx, tenant, new Date(now))
    );

    expect(today).toBe(date);
  });
});
