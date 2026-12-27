/**
 * `PATCH /api/v1/settings` with a stored time zone this runtime does not know:
 * sending it back unchanged is accepted, another unknown value is refused.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { POST as login } from "../../src/pages/api/v1/auth/login";
import { PATCH as patchSettings } from "../../src/pages/api/v1/settings";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

// Built at runtime: GitGuardian scans every committed literal.
const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const EMAIL = "zone-owner@example.com";

let tenantId = "";
let token = "";

function patch(body: unknown) {
  return invoke(patchSettings, {
    method: "PATCH",
    path: "/api/v1/settings",
    routePattern: "/api/v1/settings",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`
    },
    body,
    locals: { correlationId: crypto.randomUUID() }
  });
}

suite("tenant settings with a stored unknown time zone", () => {
  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Zone Co",
          tenantCode: "zone-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: EMAIL,
          ownerPassword: PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );
    tenantId = setup.body.data.tenantId;

    const session = await invoke<{ data: { token: string } }>(login, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: {
        "content-type": "application/json",
        "x-awcms-tenant-id": tenantId
      },
      body: { loginIdentifier: EMAIL, password: PASSWORD },
      cookies: createCookieJar()
    });
    token = session.body.data.token;

    await getHandlerAdminSql()`
      INSERT INTO awcms_tenant_settings (tenant_id, timezone)
      VALUES (${tenantId}, 'Mars/Olympus')
      ON CONFLICT (tenant_id) DO UPDATE SET timezone = 'Mars/Olympus'
    `;
  });

  afterAll(async () => {
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  test("the stored value can be sent back with another change", async () => {
    const answer = await patch({
      tenantName: "Zone Company",
      timezone: "Mars/Olympus"
    });

    expect(answer.status).toBe(200);
  });

  test("a different unknown value is refused", async () => {
    expect((await patch({ timezone: "Mars/Phobos" })).status).toBe(400);
  });
});
