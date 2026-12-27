/**
 * An optional field with a value of another type gets a 400 that names it, and
 * nothing is stored (Issue #2430). Such a value counted as a field that was not
 * sent. Here are the routes that have one or two such fields each.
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
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { computeSyncSignatureV2 } from "../../src/modules/sync-storage/domain/sync-hmac";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as planLifecycle } from "../../src/pages/api/v1/data-lifecycle/dry-run";
import { POST as previewMail } from "../../src/pages/api/v1/email/templates/[id]/preview";
import { DELETE as deleteDraft } from "../../src/pages/api/v1/form-drafts/[id]";
import { PUT as setRepository } from "../../src/pages/api/v1/omes/repository-progress/config";
import { POST as createExport } from "../../src/pages/api/v1/reports/exports/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as syncPull } from "../../src/pages/api/v1/sync/pull";
import { POST as previewTheme } from "../../src/pages/api/v1/theming/preview";
import {
  DELETE as deleteDefinition,
  PUT as changeDefinition
} from "../../src/pages/api/v1/workflows/definitions/[id]";
import { POST as createDefinition } from "../../src/pages/api/v1/workflows/definitions/index";
import { POST as validateDefinition } from "../../src/pages/api/v1/workflows/definitions/[id]/validate";
import { POST as revokeDelegation } from "../../src/pages/api/v1/workflows/delegations/[id]/revoke";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const SYNC_SECRET = randomBytes(24).toString("hex");
const COLLEAGUE_TOKEN = generateSessionToken();

// Nothing has this id: a request that passes the checks gets a 404.
const NOTHING = "/6f1c2f0e-8f5b-4d53-9d6e-3a1f7a0c9b11";
const NOT_TEXT = [7, false, ["a"], { text: "a" }];

type Method = "POST" | "PUT" | "DELETE";
type Route = [method: Method, path: string, handler: APIRoute, body?: object];

const ROUTES = {
  plan: [
    "POST",
    "/api/v1/data-lifecycle/dry-run",
    planLifecycle,
    { descriptorKey: "logging.audit_events" }
  ],
  mail: ["POST", `/api/v1/email/templates${NOTHING}/preview`, previewMail],
  draft: ["DELETE", `/api/v1/form-drafts${NOTHING}`, deleteDraft],
  repository: [
    "PUT",
    "/api/v1/omes/repository-progress/config",
    setRepository,
    { owner: "example", name: "example" }
  ],
  export: [
    "POST",
    "/api/v1/reports/exports",
    createExport,
    { projectionKey: "none", format: "csv", scheduleIntervalMinutes: 1440 }
  ],
  theme: ["POST", "/api/v1/theming/preview", previewTheme],
  definition: [
    "DELETE",
    `/api/v1/workflows/definitions${NOTHING}`,
    deleteDefinition
  ],
  delegation: [
    "POST",
    `/api/v1/workflows/delegations${NOTHING}/revoke`,
    revokeDelegation
  ]
} satisfies Record<string, Route>;

const GRAPH = {
  startNodeId: "manager",
  nodes: [
    {
      id: "manager",
      type: "approval",
      name: "Manager",
      assigneeTenantUserIds: ["11111111-1111-4111-8111-111111111111"],
      quorumRule: "all",
      onApprove: "approved",
      onReject: "rejected"
    },
    { id: "approved", type: "end", outcome: "approved" },
    { id: "rejected", type: "end", outcome: "rejected" }
  ]
};

const TABLES = [
  "awcms_audit_events",
  "awcms_idempotency_keys",
  "awcms_omes_repository_progress_config"
];

const suite = integrationEnabled ? describe : describe.skip;

suite("the optional fields of other routes", () => {
  let owner: Record<string, string>;
  // Signed in, without any permission.
  let colleague: Record<string, string>;
  const SYNC = {
    AWCMS_SYNC_ENABLED: "true",
    AWCMS_SYNC_HMAC_SECRET: SYNC_SECRET
  };
  const before = Object.keys(SYNC).map((name) => [name, process.env[name]]);

  const send = (name: keyof typeof ROUTES, fields: object, caller = owner) => {
    const [method, path, handler, body] = ROUTES[name] as Route;

    return invoke(handler, {
      method,
      path,
      routePattern: path.replace(NOTHING, "/[id]"),
      params: { id: NOTHING.slice(1) },
      headers: { ...caller, "idempotency-key": crypto.randomUUID() },
      body: { ...body, ...fields },
      locals: { correlationId: crypto.randomUUID() }
    });
  };

  const pull = (body: unknown, secret = SYNC_SECRET) => {
    const tenantId = owner["x-awcms-tenant-id"]!;
    const node = "till-1";
    const timestamp = new Date().toISOString();

    return invoke(syncPull as APIRoute, {
      method: "POST",
      path: "/api/v1/sync/pull",
      headers: {
        "content-type": "application/json",
        "x-awcms-tenant-id": tenantId,
        "x-awcms-node-id": node,
        "x-awcms-timestamp": timestamp,
        "x-awcms-signature-version": "2",
        "x-awcms-signature": computeSyncSignatureV2(
          secret,
          tenantId,
          node,
          timestamp,
          JSON.stringify(body)
        )
      },
      body
    });
  };

  const definitions = "/api/v1/workflows/definitions";
  const definition = (description: unknown) => ({
    workflowKey: `demo_${crypto.randomUUID().slice(0, 8)}`,
    name: "Demo",
    graph: GRAPH,
    factsSchema: [{ key: "amount", type: "number", description }]
  });
  const onDefinitions = (
    handler: APIRoute,
    method: Method,
    body: object,
    id?: string,
    caller = owner
  ) =>
    invoke<{
      data: {
        valid?: boolean;
        definition?: { id: string; factsSchema: unknown };
      };
    }>(handler, {
      method,
      path: id ? `${definitions}/${id}` : definitions,
      ...(id ? { params: { id } } : {}),
      headers: { ...caller, "idempotency-key": crypto.randomUUID() },
      body,
      locals: { correlationId: crypto.randomUUID() }
    });

  const stored = async () =>
    Promise.all(
      TABLES.map(async (table) => {
        const [row] = (await getHandlerAdminSql().unsafe(
          `SELECT count(*)::int AS n FROM ${table}`
        )) as { n: number }[];

        return [table, row!.n];
      })
    );

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    Object.assign(process.env, SYNC);

    const loginIdentifier = "other-fields-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Other Fields Co",
          tenantCode: "other-fields-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: loginIdentifier,
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );
    const tenant = {
      "content-type": "application/json",
      "x-awcms-tenant-id": setup.body.data.tenantId
    };
    const login = await invoke<{ data: { token: string } }>(authLogin, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: tenant,
      body: { loginIdentifier, password: OWNER_PASSWORD },
      cookies: createCookieJar()
    });

    owner = { ...tenant, authorization: `Bearer ${login.body.data.token}` };

    const tenantId = setup.body.data.tenantId;

    await getHandlerAdminSql()`
      WITH profile AS (
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId}, 'person', 'Colleague') RETURNING id
      ), identity AS (
        INSERT INTO awcms_identities
          (tenant_id, profile_id, login_identifier, password_hash)
        SELECT ${tenantId}, id, 'other-fields-colleague@example.com', 'x'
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
      SELECT ${tenantId}, id FROM identity
    `;
    colleague = { ...tenant, authorization: `Bearer ${COLLEAGUE_TOKEN}` };
  });

  afterAll(async () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
    await teardownHandlerDatabase();
  });

  test.each<[keyof typeof ROUTES, string, unknown[], string]>([
    [
      "plan",
      "retentionDaysOverride",
      ["30", null, 30.5, true],
      "retentionDaysOverride must be an integer."
    ],
    ["mail", "locale", [...NOT_TEXT, null], "locale must be a string."],
    [
      "mail",
      "variables",
      ["a", 7, null, ["a"]],
      "variables must be an object."
    ],
    ["draft", "reason", NOT_TEXT, "reason must be a string or null."],
    [
      "repository",
      "useToken",
      ["true", 1, null],
      "useToken must be a boolean."
    ],
    ["export", "filter", ["a", 7, null, []], "filter must be an object."],
    [
      "theme",
      "ttlMinutes",
      ["30", null, 0, -5, 1.5],
      "ttlMinutes must be a positive integer."
    ],
    ["definition", "reason", [...NOT_TEXT, null], "reason must be a string."],
    ["delegation", "reason", [...NOT_TEXT, null], "reason must be a string."]
  ])("%s refuses a wrong %s", async (name, field, values, message) => {
    const before = await stored();

    for (const value of values) {
      const response = await send(name, { [field]: value });

      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain(
        JSON.stringify(message).slice(1, -1)
      );
    }
    expect(await stored()).toEqual(before);
  });

  // 404 and "no draft" come after the checks of the fields.
  test.each<[keyof typeof ROUTES, object, number]>([
    ["plan", {}, 200],
    ["plan", { retentionDaysOverride: 99_999 }, 200],
    ["mail", {}, 404],
    ["mail", { locale: "id", variables: { name: "A" } }, 404],
    ["draft", {}, 404],
    ["draft", { reason: null }, 404],
    ["draft", { reason: "Not needed" }, 404],
    ["repository", {}, 200],
    ["repository", { useToken: true }, 200],
    ["export", {}, 404],
    ["export", { filter: {} }, 404],
    ["theme", {}, 400],
    ["theme", { ttlMinutes: 600 }, 400],
    ["definition", {}, 404],
    ["definition", { reason: "Not needed" }, 404],
    ["delegation", {}, 404],
    ["delegation", { reason: "Not needed" }, 404]
  ])("%s still takes %j", async (name, fields, status) => {
    const response = await send(name, fields);

    expect(JSON.stringify(response.body)).not.toContain("VALIDATION_ERROR");
    expect(response.status).toBe(status);
  });

  test.each([" ", " 50", "5e1", "1.5", "-1", true, false, -1, 1.5, [[50]]])(
    "a node that asks for %j events is refused",
    async (limit) => {
      const response = await pull({ limit });

      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain(
        "limit must be a positive integer."
      );
    }
  );

  test.each([
    {},
    { limit: 50 },
    { limit: "50" },
    { limit: 5000 },
    { limit: null },
    { limit: 0 },
    { limit: "0" },
    { limit: "" }
  ])("a node that sends %j gets past the check", async (body) => {
    // A node that nobody has admitted yet.
    const response = await pull(body);

    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).toContain("Sync node is not active.");
  });

  test("a wrong signature is answered before a wrong limit", async () => {
    const response = await pull({ limit: true }, "not-the-secret");

    expect(response.status).toBe(401);
    expect(JSON.stringify(response.body)).not.toContain("limit");
  });

  test("a caller without the permission is not told which field is wrong", async () => {
    const wrong = { name: 7, factsSchema: definition(7).factsSchema };

    for (const response of [
      await send("definition", { reason: 7 }, colleague),
      await send("delegation", { reason: 7 }, colleague),
      await send("theme", { ttlMinutes: "30" }, colleague),
      await onDefinitions(
        createDefinition,
        "POST",
        wrong,
        undefined,
        colleague
      ),
      await onDefinitions(
        changeDefinition,
        "PUT",
        wrong,
        NOTHING.slice(1),
        colleague
      )
    ]) {
      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain("VALIDATION_ERROR");
    }
  });

  test("a definition with a wrong description of a fact is refused", async () => {
    const made = await onDefinitions(createDefinition, "POST", definition("A"));
    const { id, factsSchema } = made.body.data.definition!;

    expect(made.status).toBe(200);
    for (const value of [...NOT_TEXT, null]) {
      const problem = JSON.stringify({
        field: "factsSchema[0].description",
        message: "must be a string."
      });
      const { factsSchema: wrong } = definition(value);

      for (const response of [
        await onDefinitions(createDefinition, "POST", definition(value)),
        await onDefinitions(changeDefinition, "PUT", { factsSchema: wrong }, id)
      ]) {
        expect(response.status).toBe(400);
        expect(JSON.stringify(response.body)).toContain(problem);
      }

      const checked = await onDefinitions(
        validateDefinition,
        "POST",
        { factsSchema: wrong },
        id
      );
      expect(checked.body.data.valid).toBe(false);
      expect(JSON.stringify(checked.body)).toContain(problem);
    }

    const renamed = await onDefinitions(
      changeDefinition,
      "PUT",
      { name: "Renamed" },
      id
    );
    expect(renamed.body.data.definition!.factsSchema).toEqual(factsSchema);
  });

  // Such a description could be stored before. The people who wait for an
  // approval must not notice.
  test("a stored definition with a wrong description still works", async () => {
    const made = await onDefinitions(createDefinition, "POST", definition("A"));
    const { id } = made.body.data.definition!;

    await getHandlerAdminSql()`
      UPDATE awcms_workflow_definitions
      SET facts_schema = '[{"key": "amount", "type": "number", "description": 7}]'
      WHERE id = ${id}
    `;

    const checked = await onDefinitions(validateDefinition, "POST", {}, id);
    const renamed = await onDefinitions(
      changeDefinition,
      "PUT",
      { name: "Renamed" },
      id
    );

    expect(checked.body.data.valid).toBe(true);
    expect(renamed.status).toBe(200);
  });
});
