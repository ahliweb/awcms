/**
 * A field of another type, an empty date, and a field that the route does not
 * take get a 400 that names the field (Issue #2305). These routes read their body
 * themselves and used to go on without such a field: a role whose end was sent as
 * a number was given without an end.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as createHold } from "../../src/pages/api/v1/data-lifecycle/legal-holds";
import { POST as createAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/index";
import { POST as createException } from "../../src/pages/api/v1/identity/business-scope/exceptions/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const COLLEAGUE_TOKEN = randomBytes(24).toString("hex");

const ROUTES: Record<string, [string, APIRoute]> = {
  assignment: [
    "/api/v1/identity/business-scope/assignments",
    createAssignment as APIRoute
  ],
  exception: [
    "/api/v1/identity/business-scope/exceptions",
    createException as APIRoute
  ],
  hold: ["/api/v1/data-lifecycle/legal-holds", createHold]
};

const NOW = new Date().toISOString();
const IN_A_WEEK = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const IN_2099 = "2099-12-31T00:00:00.000Z";
const IN_2099_AS_NUMBER = Date.parse(IN_2099);

// `data` holds one entry: what was created.
type Reply = { data: Record<string, object> };
const created = (reply: Reply) => Object.values(reply.data)[0]!;

const suite = integrationEnabled ? describe : describe.skip;

suite("the fields of a body", () => {
  let owner: Record<string, string>;
  let colleague: Record<string, string>;
  let valid: Record<string, object>;
  let optional: Record<string, object>;

  const post = (
    name: string,
    fields: object,
    caller = owner,
    key = crypto.randomUUID()
  ) => {
    const [path, handler] = ROUTES[name]!;

    return invoke<Reply>(handler, {
      method: "POST",
      path,
      routePattern: path,
      headers: { ...caller, "idempotency-key": key },
      body: { ...valid[name], ...fields },
      locals: { correlationId: crypto.randomUUID() }
    });
  };

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const loginIdentifier = "body-fields-owner@example.com";
    const setup = await invoke<{
      data: { tenantId: string; officeId: string };
    }>(setupInitialize, {
      method: "POST",
      path: "/api/v1/setup/initialize",
      headers: { "content-type": "application/json" },
      body: {
        tenantName: "Body Fields Co",
        tenantCode: "body-fields-co",
        officeCode: "hq",
        officeName: "HQ",
        ownerLoginIdentifier: loginIdentifier,
        ownerPassword: OWNER_PASSWORD,
        ownerDisplayName: "Owner"
      }
    });
    const { tenantId, officeId } = setup.body.data;
    const tenant = {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    };
    const login = await invoke<{ data: { token: string } }>(authLogin, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: tenant,
      body: { loginIdentifier, password: OWNER_PASSWORD },
      cookies: createCookieJar()
    });

    // Nobody may give a role to themselves, so there is a second person. They
    // hold no role.
    const [second] = (await getHandlerAdminSql()`
      WITH profile AS (
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId}, 'person', 'Colleague') RETURNING id
      ), identity AS (
        INSERT INTO awcms_identities
          (tenant_id, profile_id, login_identifier, password_hash)
        SELECT ${tenantId}, id, 'body-fields-colleague@example.com', 'x'
        FROM profile RETURNING id
      ), opened AS (
        INSERT INTO awcms_sessions
          (tenant_id, identity_id, token_hash, expires_at, assurance_level,
           last_authenticated_at)
        SELECT ${tenantId}, id, ${hashSessionToken(COLLEAGUE_TOKEN)},
               now() + interval '1 hour', 'aal1', now()
        FROM identity
      )
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      SELECT ${tenantId}, id FROM identity RETURNING id
    `) as { id: string }[];

    const [role] = (await getHandlerAdminSql()`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, 'stand-in', 'Stand-in') RETURNING id
    `) as { id: string }[];

    owner = { ...tenant, authorization: `Bearer ${login.body.data.token}` };
    colleague = { ...tenant, authorization: `Bearer ${COLLEAGUE_TOKEN}` };
    valid = {
      assignment: {
        tenantUserId: second!.id,
        scopeType: "office",
        scopeId: officeId
      },
      exception: {
        ruleKey: "data_lifecycle.legal_hold_maker_checker",
        subjectTenantUserId: second!.id,
        justification: "Nobody else is available this week.",
        effectiveTo: IN_A_WEEK
      },
      hold: {
        scopeDescription: "All records",
        reason: "A dispute with a supplier",
        authorityReference: "Letter 1"
      }
    };
    optional = {
      assignment: {
        roleId: role!.id,
        effectiveFrom: NOW,
        effectiveTo: IN_2099,
        isTemporary: true,
        reason: "Stands in for a colleague"
      },
      exception: { scopeType: "office", scopeId: officeId, effectiveFrom: NOW },
      hold: { descriptorKey: "logging.audit_events", endsAt: IN_2099 }
    };
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  test.each<[string, object, string]>([
    [
      "assignment",
      { effectiveTo: IN_2099_AS_NUMBER },
      "effectiveTo must be a string."
    ],
    [
      "assignment",
      { effectiveTo: "" },
      "effectiveTo must be a valid date when provided."
    ],
    [
      "assignment",
      { effectiveUntil: IN_2099 },
      "Unknown field: effectiveUntil."
    ],
    ["assignment", { isTemporary: "true" }, "isTemporary must be a boolean."],
    ["assignment", { effectiveFrom: 0 }, "effectiveFrom must be a string."],
    [
      "assignment",
      { effectiveFrom: "" },
      "effectiveFrom must be a valid date."
    ],
    ["assignment", { roleId: 7 }, "roleId must be a string."],
    ["assignment", { reason: 7 }, "reason must be a string."],
    ["exception", { effectiveFrom: 0 }, "effectiveFrom must be a string."],
    ["exception", { effectiveFrom: "" }, "effectiveFrom must be a valid date."],
    [
      "exception",
      { scopeType: 7, scopeId: 7 },
      "scopeType must be a string. scopeId must be a string."
    ],
    ["exception", { startsAt: IN_2099 }, "Unknown field: startsAt."],
    ["hold", { endsAt: IN_2099_AS_NUMBER }, "endsAt must be a string."],
    ["hold", { endsAt: "" }, "endsAt must be a valid date when provided."],
    ["hold", { expiresAt: IN_2099 }, "Unknown field: expiresAt."],
    ["hold", { descriptorKey: 7 }, "descriptorKey must be a string."]
  ])("%s refuses %j", async (name, fields, message) => {
    const response = await post(name, fields);

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(message);
  });

  test.each(["assignment", "exception", "hold"])(
    "%s does not tell a caller without the permission which field is wrong",
    async (name) => {
      const response = await post(name, { effectiveUntil: 7 }, colleague);

      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain("effectiveUntil");
    }
  );

  test.each(["assignment", "exception", "hold"])(
    "%s looks up the key before it looks at the fields",
    async (name) => {
      const key = crypto.randomUUID();
      const first = await post(name, {}, owner, key);
      const second = await post(name, { effectiveUntil: 7 }, owner, key);

      expect(first.status).toBe(200);
      expect(second.status).toBe(409);
    }
  );

  test.each(["assignment", "exception", "hold"])(
    "%s keeps every field that it takes",
    async (name) => {
      const { body, status } = await post(name, optional[name]!);

      expect(status).toBe(200);
      expect(created(body)).toMatchObject(optional[name]!);
    }
  );

  test.each<[string, object]>([
    [
      "assignment",
      { roleId: null, effectiveTo: null, isTemporary: false, reason: null }
    ],
    ["exception", { scopeType: null, scopeId: null }],
    ["hold", { descriptorKey: null, endsAt: null }]
  ])("%s reads null as not sent", async (name, kept) => {
    const nothing = Object.fromEntries(
      Object.keys(optional[name]!).map((field) => [field, null])
    );
    const { body, status } = await post(name, nothing);

    expect(status).toBe(200);
    expect(created(body)).toMatchObject(kept);
  });
});
