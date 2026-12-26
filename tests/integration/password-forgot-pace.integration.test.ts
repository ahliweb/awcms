/**
 * `POST /api/v1/auth/password/forgot` answers at one pace whether or not the
 * identifier belongs to an account, and waits for that pace with no work-class
 * slot and no transaction held.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { hashPassword } from "../../src/lib/auth/password";
import { getWorkClassSaturation } from "../../src/lib/database/work-class";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as forgotPOST } from "../../src/pages/api/v1/auth/password/forgot";
import {
  getHandlerAdminSql,
  ensureHandlerDatabaseReady,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT = "77777777-7777-4777-8777-777777777777";
const KNOWN = "known@example.com";
const STEP_MS = 500;

async function forgot(loginIdentifier: string): Promise<number> {
  resetRateLimitForTests();
  const started = performance.now();
  const { status } = await invoke(forgotPOST, {
    method: "POST",
    path: "/api/v1/auth/password/forgot",
    headers: {
      "x-awcms-tenant-id": TENANT,
      "content-type": "application/json"
    },
    body: { loginIdentifier }
  });

  expect(status).toBe(200);

  return performance.now() - started;
}

suite("the pace of the forgot-password answer", () => {
  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    const admin = getHandlerAdminSql();
    const [profile, identity] = [crypto.randomUUID(), crypto.randomUUID()];

    await admin`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${TENANT}, 'pace', 'Pace', 'Pace', 'active', 'en', 'light')
    `;
    await admin`
      INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name, status)
      VALUES (${profile}, ${TENANT}, 'person', 'Account Owner', 'active')
    `;
    await admin`
      INSERT INTO awcms_identities
        (id, tenant_id, profile_id, login_identifier, password_hash, status)
      VALUES (${identity}, ${TENANT}, ${profile}, ${KNOWN},
              ${await hashPassword("original-password")}, 'active')
    `;
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id, status)
      VALUES (${TENANT}, ${identity}, 'active')
    `;
  });

  afterAll(async () => {
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  test("a known and an unknown identifier are both answered at a full step", async () => {
    for (const identifier of [KNOWN, "nobody@example.com"]) {
      const elapsed = await forgot(identifier);
      const past = elapsed % STEP_MS;

      expect(elapsed).toBeGreaterThan(STEP_MS - 5);
      // Just after a step, or a timer that fired a moment before it.
      expect(past < 100 || past > STEP_MS - 5).toBe(true);
    }
  });

  test("nothing in the database is held while the answer waits", async () => {
    const pending = forgot(KNOWN);
    await Bun.sleep(300);

    expect(getWorkClassSaturation().map((gate) => gate.active)).toEqual(
      getWorkClassSaturation().map(() => 0)
    );
    const open = (await getHandlerAdminSql()`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'
    `) as { n: number }[];
    expect(open[0]!.n).toBe(0);

    // The work itself is done: the link was issued before the wait.
    const issued = (await getHandlerAdminSql()`
      SELECT count(*)::int AS n FROM awcms_password_reset_tokens
      WHERE tenant_id = ${TENANT} AND used_at IS NULL
    `) as { n: number }[];
    expect(issued[0]!.n).toBe(1);

    await pending;
  });
});
