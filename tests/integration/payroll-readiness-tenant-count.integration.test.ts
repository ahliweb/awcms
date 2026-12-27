/**
 * The payroll line of readiness runs as the application role, which sees a
 * FORCE RLS table only inside a tenant (Issue #2401).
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

import { checkPayrollAddendumOnRecord } from "../../scripts/security-readiness";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const TENANTS = [
  "7b0f1c2e-1d34-4a8b-9a11-000000000001",
  "7b0f1c2e-1d34-4a8b-9a11-000000000002"
] as const;

let handlerReady = false;

suite("payroll line of readiness, counted per tenant", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    const admin = getHandlerAdminSql();

    await admin`
      INSERT INTO awcms_modules (module_key, module_name)
      VALUES ('hr_payroll', 'HR Payroll')
      ON CONFLICT (module_key) DO NOTHING
    `;
    for (const [index, id] of TENANTS.entries()) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${`payroll-count-${index}`}, 'Example Tenant')
      `;
    }
  });

  test("an enabled row is counted as the application role", async () => {
    if (!handlerReady) return;
    const app = new Bun.SQL(process.env.DATABASE_URL!, {
      max: 2,
      // The role, and the setting `sql/019` gives its own login.
      connection: {
        role: "awcms_app",
        "app.current_tenant_id": "00000000-0000-0000-0000-000000000000"
      }
    });

    try {
      const off = await checkPayrollAddendumOnRecord({}, { client: app });

      expect(off.status).toBe("pass");

      await getHandlerAdminSql()`
        INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
        VALUES (${TENANTS[1]}, 'hr_payroll', true)
      `;

      const enabled = await checkPayrollAddendumOnRecord({}, { client: app });

      expect(enabled.status).toBe("fail");
      expect(enabled.evidence).toContain("1 tenant row(s)");
    } finally {
      await app.close();
    }
  });
});
