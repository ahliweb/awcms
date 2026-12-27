/**
 * The public auth routes give an unknown tenant the same answer as a known one
 * that is handed an unknown token or address. `awcms_audit_events.tenant_id`
 * is a foreign key, so the unknown tenant goes to the log instead.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { APIRoute } from "astro";

import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as acceptPOST } from "../../src/pages/api/v1/auth/invitations/[token]/accept";
import { GET as previewGET } from "../../src/pages/api/v1/auth/invitations/[token]";
import { POST as forgotPOST } from "../../src/pages/api/v1/auth/password/forgot";
import { POST as resetPOST } from "../../src/pages/api/v1/auth/password/reset";
import { POST as registerPOST } from "../../src/pages/api/v1/auth/register";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase,
  type InvokeOptions
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const KNOWN_TENANT = "88888888-8888-4888-8888-888888888888";
const UNKNOWN_TENANT = "99999999-9999-4999-8999-999999999999";
const TOKEN = "no-such-token-000000000000000000000000";

type Case = {
  name: string;
  action: string;
  handler: APIRoute;
  status: number;
  options: InvokeOptions;
};

const CASES: Case[] = [
  {
    name: "invitation preview",
    action: "invitation_preview_failed",
    handler: previewGET,
    status: 404,
    options: {
      path: `/api/v1/auth/invitations/${TOKEN}`,
      params: { token: TOKEN }
    }
  },
  {
    name: "invitation accept",
    action: "invitation_accept_failed",
    handler: acceptPOST,
    status: 404,
    options: {
      method: "POST",
      path: `/api/v1/auth/invitations/${TOKEN}/accept`,
      params: { token: TOKEN },
      body: { displayName: "Ada", password: "a-long-enough-password-1" }
    }
  },
  {
    name: "password forgot",
    action: "password_reset_requested",
    handler: forgotPOST,
    status: 200,
    options: {
      method: "POST",
      path: "/api/v1/auth/password/forgot",
      body: { loginIdentifier: "nobody@example.com" }
    }
  },
  {
    name: "password reset",
    action: "password_reset_failed",
    handler: resetPOST,
    status: 400,
    options: {
      method: "POST",
      path: "/api/v1/auth/password/reset",
      body: { token: TOKEN, newPassword: "a-long-enough-password-1" }
    }
  },
  {
    name: "register",
    action: "registration_requested",
    handler: registerPOST,
    status: 200,
    options: {
      method: "POST",
      path: "/api/v1/auth/register",
      body: { loginIdentifier: "nobody@example.com", displayName: "Ada" }
    }
  }
];

async function answer(item: Case, tenantId: string) {
  resetRateLimitForTests();
  const { status, body } = await invoke<Record<string, unknown>>(item.handler, {
    ...item.options,
    headers: {
      "x-awcms-tenant-id": tenantId,
      "content-type": "application/json"
    }
  });
  const { meta: _meta, ...rest } = body;

  return { status, body: rest };
}

async function auditRows(action: string): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_audit_events WHERE action = ${action}
  `) as { n: number }[];

  return rows[0]!.n;
}

suite("public auth routes with an unknown tenant", () => {
  const previousRegistration = process.env.AUTH_SELF_REGISTRATION_ENABLED;

  beforeAll(async () => {
    process.env.AUTH_SELF_REGISTRATION_ENABLED = "true";
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    await getHandlerAdminSql()`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${KNOWN_TENANT}, 'known', 'Known', 'Known', 'active', 'en', 'light')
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

  for (const item of CASES) {
    test(`${item.name}: the answer is the same as for a known tenant`, async () => {
      const known = await answer(item, KNOWN_TENANT);
      const warnings = spyOn(console, "warn");
      let logged: string;
      let unknown: Awaited<ReturnType<typeof answer>>;

      try {
        unknown = await answer(item, UNKNOWN_TENANT);
        logged = warnings.mock.calls.map((call) => String(call[0])).join("\n");
      } finally {
        warnings.mockRestore();
      }

      expect(known.status).toBe(item.status);
      expect(unknown).toEqual(known);
      // The known tenant is audited, the unknown one is only logged.
      expect(await auditRows(item.action)).toBe(1);
      expect(logged).toContain(`identity_access.${item.action}.unknown_tenant`);
    });
  }
});
