/**
 * `POST /api/v1/auth/register` and `POST /api/v1/newsletter/subscribe` answer
 * at a fixed pace and hold nothing in the database while they wait. The clock
 * is injected: it stands still, so the wait asked for is exactly one step.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { APIRoute } from "astro";

import { getWorkClassSaturation } from "../../src/lib/database/work-class";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as registerPOST } from "../../src/pages/api/v1/auth/register";
import { POST as subscribePOST } from "../../src/pages/api/v1/newsletter/subscribe";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT = "66666666-6666-4666-8666-666666666666";
const STEP_MS = 500;

async function pacedWaits(handler: APIRoute, path: string, body: unknown) {
  resetRateLimitForTests();
  const waits: { ms: number; busy: number }[] = [];
  const now = spyOn(performance, "now").mockReturnValue(1_000);
  const sleep = spyOn(Bun, "sleep").mockImplementation((async (ms: number) => {
    waits.push({
      ms,
      busy: getWorkClassSaturation().reduce((sum, gate) => sum + gate.active, 0)
    });
  }) as typeof Bun.sleep);

  try {
    const { status } = await invoke(handler, {
      method: "POST",
      path,
      headers: {
        "x-awcms-tenant-id": TENANT,
        "content-type": "application/json"
      },
      body
    });

    expect(status).toBe(200);
  } finally {
    sleep.mockRestore();
    now.mockRestore();
  }

  return waits;
}

suite("the pace of public answers", () => {
  const previousRegistration = process.env.AUTH_SELF_REGISTRATION_ENABLED;

  beforeAll(async () => {
    process.env.AUTH_SELF_REGISTRATION_ENABLED = "true";
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    await getHandlerAdminSql()`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${TENANT}, 'pace2', 'Pace', 'Pace', 'active', 'en', 'light')
    `;
  });

  afterAll(async () => {
    if (previousRegistration === undefined) {
      delete process.env.AUTH_SELF_REGISTRATION_ENABLED;
    } else {
      process.env.AUTH_SELF_REGISTRATION_ENABLED = previousRegistration;
    }
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  test("register waits one step, outside the transaction", async () => {
    expect(
      await pacedWaits(registerPOST, "/api/v1/auth/register", {
        loginIdentifier: "new@example.com",
        displayName: "Ada"
      })
    ).toEqual([{ ms: STEP_MS, busy: 0 }]);
  });

  test("newsletter subscribe waits one step, outside the transaction", async () => {
    expect(
      await pacedWaits(subscribePOST, "/api/v1/newsletter/subscribe", {
        email: "reader@example.com"
      })
    ).toEqual([{ ms: STEP_MS, busy: 0 }]);
  });
});
