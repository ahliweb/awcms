/**
 * A field of another type, an empty date, and a field that the route does not
 * take get a 400 that names the field (Issues #2305 and #2307). These routes used
 * to go on without such a field: a role whose end was sent as a number was given
 * without an end, and an import with `"dryRun": "true"` was a real one.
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
import { POST as evaluateAccess } from "../../src/pages/api/v1/access/evaluate";
import { PUT as replacePolicy } from "../../src/pages/api/v1/access/policies/[id]";
import { POST as createPolicy } from "../../src/pages/api/v1/access/policies/index";
import { POST as simulatePolicy } from "../../src/pages/api/v1/access/policies/simulate";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { PATCH as changeProvider } from "../../src/pages/api/v1/auth/sso-providers/[id]";
import { POST as createProvider } from "../../src/pages/api/v1/auth/sso-providers/index";
import { POST as archiveComment } from "../../src/pages/api/v1/comments/admin/[id]/archive";
import { POST as deleteComment } from "../../src/pages/api/v1/comments/admin/[id]/delete";
import { POST as moderateComment } from "../../src/pages/api/v1/comments/admin/[id]/moderate";
import { POST as restoreComment } from "../../src/pages/api/v1/comments/admin/[id]/restore";
import { POST as moderateComments } from "../../src/pages/api/v1/comments/admin/bulk-moderate";
import { POST as createHold } from "../../src/pages/api/v1/data-lifecycle/legal-holds";
import { POST as createAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/index";
import { POST as approveException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/approve";
import { POST as rejectException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/reject";
import { POST as createException } from "../../src/pages/api/v1/identity/business-scope/exceptions/index";
import { POST as addIdentifier } from "../../src/pages/api/v1/profiles/[id]/identifiers";
import { POST as importRedirects } from "../../src/pages/api/v1/seo/redirects/import";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  GET as readSidebar,
  PUT as saveSidebar
} from "../../src/pages/api/v1/tenant/navigation/sidebar";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const COLLEAGUE_TOKEN = generateSessionToken();

const ROUTES: Record<string, [path: string, handler: APIRoute, table: string]> =
  {
    assignment: [
      "/api/v1/identity/business-scope/assignments",
      createAssignment as APIRoute,
      "awcms_business_scope_assignments"
    ],
    exception: [
      "/api/v1/identity/business-scope/exceptions",
      createException as APIRoute,
      "awcms_sod_conflict_exceptions"
    ],
    hold: [
      "/api/v1/data-lifecycle/legal-holds",
      createHold,
      "awcms_data_lifecycle_legal_holds"
    ],
    import: [
      "/api/v1/seo/redirects/import",
      importRedirects,
      "awcms_seo_redirects"
    ],
    policy: [
      "/api/v1/access/policies",
      createPolicy as APIRoute,
      "awcms_abac_policies"
    ]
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
  let valid: Record<string, () => object>;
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
      body: { ...valid[name]!(), ...fields },
      locals: { correlationId: crypto.randomUUID() }
    });
  };

  const replace = (id: string, body: object) =>
    invoke(replacePolicy as APIRoute, {
      method: "PUT",
      path: `/api/v1/access/policies/${id}`,
      routePattern: "/api/v1/access/policies/[id]",
      params: { id },
      headers: owner,
      body,
      locals: { correlationId: crypto.randomUUID() }
    });

  /** `request` holds what differs from a request that is complete. */
  const simulate = (
    { request, ...rest }: Record<string, unknown>,
    caller = owner
  ) => {
    const path = "/api/v1/access/policies/simulate";
    const complete = {
      moduleKey: "sales",
      activityCode: "invoice",
      action: "update"
    };

    return invoke(simulatePolicy as APIRoute, {
      method: "POST",
      path,
      routePattern: path,
      headers: caller,
      body: {
        request:
          typeof request === "string"
            ? request
            : { ...complete, ...(request as object | undefined) },
        ...rest
      },
      locals: { correlationId: crypto.randomUUID() }
    });
  };

  const policyRow = async (id: string) => {
    const [row] = await getHandlerAdminSql()`
      SELECT to_jsonb(p) AS policy FROM awcms_abac_policies p WHERE id = ${id}
    `;

    return row.policy;
  };

  const stored = async (name: string) => {
    const [row] = await getHandlerAdminSql().unsafe(
      `SELECT count(*)::int AS rows FROM ${ROUTES[name]![2]}`
    );

    return row.rows as number;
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
      assignment: () => ({
        tenantUserId: second!.id,
        scopeType: "office",
        scopeId: officeId
      }),
      exception: () => ({
        ruleKey: "data_lifecycle.legal_hold_maker_checker",
        subjectTenantUserId: second!.id,
        justification: "Nobody else is available this week.",
        effectiveTo: IN_A_WEEK
      }),
      hold: () => ({
        scopeDescription: "All records",
        reason: "A dispute with a supplier",
        authorityReference: "Letter 1"
      }),
      // Two with the same path or the same code would collide.
      import: () => ({
        redirects: [{ sourcePath: `/${crypto.randomUUID()}`, target: "/new" }]
      }),
      policy: () => ({
        policyCode: crypto.randomUUID(),
        effect: "deny",
        conditions: { attr: "resource.status", op: "eq", value: "closed" }
      })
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
      hold: { descriptorKey: "logging.audit_events", endsAt: IN_2099 },
      policy: {
        description: "Closed invoices stay as they are",
        moduleKey: "sales",
        activityCode: "invoice",
        action: "update",
        resourceType: "invoice",
        isActive: true
      }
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
    ["hold", { descriptorKey: 7 }, "descriptorKey must be a string."],
    ["import", { dryRun: "true" }, "dryRun must be a boolean."],
    ["import", { dryrun: true }, "Unknown field: dryrun."],
    ["policy", { isActive: "true" }, "isActive must be a boolean."],
    ["policy", { modulekey: "sales" }, "Unknown field: modulekey."],
    ["policy", { description: 7 }, "description must be a string or null."]
  ])("%s refuses %j", async (name, fields, message) => {
    const before = await stored(name);
    const response = await post(name, fields);

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(message);
    expect(await stored(name)).toBe(before);
  });

  test.each<[object, string]>([
    [{ isActive: "true" }, "isActive must be a boolean."],
    [{ moduleKey: undefined, modulekey: "sales" }, "Unknown field: modulekey."],
    [{ description: 7 }, "description must be a string or null."]
  ])("a policy is not replaced with %j", async (fields, message) => {
    const policy = { ...valid.policy!(), ...optional.policy };
    const { id } = created((await post("policy", policy)).body) as {
      id: string;
    };
    const before = await policyRow(id);
    const response = await replace(id, { ...policy, ...fields });

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(message);
    expect(await policyRow(id)).toEqual(before);
  });

  // Issue #2396: every field of the access policy routes, one wrong value each.
  test.each<[object, string]>([
    [{ policyCode: 7 }, "policyCode must be"],
    [{ effect: 7 }, "effect must be"],
    [{ description: 7 }, "description must be a string or null."],
    [{ moduleKey: 7 }, "moduleKey must be a string or null."],
    [{ activityCode: 7 }, "activityCode must be a string or null."],
    [{ action: 7 }, "action must be a string or null."],
    [{ resourceType: 7 }, "resourceType must be a string or null."],
    [{ dslVersion: "1" }, "dslVersion must be a positive integer."],
    [{ priority: "100" }, "priority must be an integer"],
    [{ conditions: "all" }, "conditions: node must be a JSON object."],
    [{ conditions: { allOf: "all" } }, "conditions.allOf"],
    [{ isActive: "true" }, "isActive must be a boolean."]
  ])(
    "a policy is neither created nor replaced with %j",
    async (fields, text) => {
      const policy = valid.policy!();
      const { id } = created((await post("policy", policy)).body) as {
        id: string;
      };
      const row = await policyRow(id);
      const rows = await stored("policy");

      for (const response of [
        await post("policy", fields),
        await replace(id, { ...policy, ...fields })
      ]) {
        expect(response.status).toBe(400);
        expect(JSON.stringify(response.body)).toContain(text);
      }
      expect(await stored("policy")).toBe(rows);
      expect(await policyRow(id)).toEqual(row);
    }
  );

  test.each<[Record<string, unknown>, string]>([
    [{ request: "read" }, "request is required."],
    [{ request: { moduleKey: 7 } }, "request.moduleKey is required."],
    [{ request: { activityCode: 7 } }, "request.activityCode is required."],
    [{ request: { action: 7 } }, "request.action is required."],
    [{ request: { resourceType: 7 } }, "request.resourceType must be"],
    [{ request: { resourceAttributes: 7 } }, "request.resourceAttributes must"],
    [{ subject: "owner" }, "subject must be an object."],
    [{ subject: { roles: "owner" } }, "subject.roles must be an array"],
    [{ subject: { tenantUserId: 7 } }, "subject.tenantUserId must be a UUID"],
    [
      { subject: { tenantUserId: "me" } },
      "subject.tenantUserId must be a UUID"
    ],
    [{ environment: 7 }, "environment must be an object."],
    [{ environment: { ipTrusted: "yes" } }, "environment.ipTrusted must be"],
    [{ environment: { now: 7 } }, "environment.now must be"]
  ])("a simulation refuses %j", async (fields, text) => {
    const response = await simulate(fields);

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(text);
  });

  test("a simulation does not tell a caller without the permission which field is wrong", async () => {
    const response = await simulate({ subject: "owner" }, colleague);

    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain("subject");
  });

  test("a simulation reads null as not sent", async () => {
    const response = await simulate({
      request: { resourceType: null },
      subject: { tenantUserId: null },
      environment: { now: null }
    });

    expect(response.status).toBe(200);
  });

  test("replacing a policy leaves isActive as it is", async () => {
    const policy = { ...valid.policy!(), isActive: true };
    const { id } = created((await post("policy", policy)).body) as {
      id: string;
    };
    const response = await replace(id, { ...policy, isActive: false });

    expect(response.status).toBe(200);
    expect(created(response.body as Reply)).toMatchObject({ isActive: true });
    expect(await policyRow(id)).toMatchObject({ is_active: true });
  });

  // Issue #2430: the optional fields of the other access and tenant routes.
  const evaluate = (fields: object) =>
    invoke<{ data: { allowed: boolean } }>(evaluateAccess, {
      method: "POST",
      path: "/api/v1/access/evaluate",
      headers: owner,
      body: {
        moduleKey: "module_management",
        activityCode: "navigation",
        action: "read",
        ...fields
      }
    });
  const evaluations = async () => {
    const [row] = await getHandlerAdminSql()`
      SELECT count(*)::int AS rows FROM awcms_abac_decision_logs
    `;

    return row.rows as number;
  };

  test.each<[object, string]>([
    [{ resourceType: 7 }, "resourceType must be a string."],
    [{ resourceType: null }, "resourceType must be a string."],
    [{ resourceType: { a: "b" } }, "resourceType must be a string."],
    [{ resourceId: 7 }, "resourceId must be a UUID."],
    [{ resourceId: null }, "resourceId must be a UUID."],
    [{ resourceId: "invoice-7" }, "resourceId must be a UUID."],
    [{ resourceAttributes: "all" }, "resourceAttributes must be an object."],
    [{ resourceAttributes: ["all"] }, "resourceAttributes must be an object."],
    [{ resourceAttributes: null }, "resourceAttributes must be an object."]
  ])("an evaluation refuses %j", async (fields, message) => {
    const before = await evaluations();
    const response = await evaluate(fields);

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(message);
    expect(await evaluations()).toBe(before);
  });

  test("an evaluation needs none of its optional fields and takes all of them", async () => {
    for (const fields of [
      {},
      {
        resourceType: "sidebar",
        resourceId: crypto.randomUUID(),
        resourceAttributes: { status: 7 }
      }
    ]) {
      const response = await evaluate(fields);

      expect(response.status).toBe(200);
      expect(response.body.data.allowed).toBe(true);
    }
  });

  const decide = (
    decision: "approve" | "reject",
    id: string,
    body: object | undefined,
    caller = owner,
    key = crypto.randomUUID()
  ) => {
    const path = "/api/v1/identity/business-scope/exceptions";

    return invoke(
      (decision === "approve" ? approveException : rejectException) as APIRoute,
      {
        method: "POST",
        path: `${path}/${id}/${decision}`,
        routePattern: `${path}/[id]/${decision}`,
        params: { id },
        headers: { ...caller, "idempotency-key": key },
        body,
        locals: { correlationId: crypto.randomUUID() }
      }
    );
  };
  /** Requested by somebody else: nobody approves their own request. */
  const pendingException = async () => {
    const { id } = created((await post("exception", {})).body) as {
      id: string;
    };
    await getHandlerAdminSql()`
      UPDATE awcms_sod_conflict_exceptions
      SET requested_by_tenant_user_id = subject_tenant_user_id WHERE id = ${id}
    `;
    return id;
  };
  /** The reason is kept in the audit entry only. */
  const exceptionRow = async (id: string) => {
    const [row] = await getHandlerAdminSql()`
      SELECT status, (
        SELECT attributes->>'decisionReason' FROM awcms_audit_events
        WHERE resource_id = ${id} AND action IN ('approve', 'reject')
      ) AS reason
      FROM awcms_sod_conflict_exceptions WHERE id = ${id}
    `;

    return { status: row.status, reason: row.reason } as {
      status: string;
      reason: string | null;
    };
  };

  describe.each(["approve", "reject"] as const)(
    "%s an exception",
    (decision) => {
      test.each([7, true, [["late"]], { a: "b" }])(
        "refuses the reason %j",
        async (decisionReason) => {
          const id = await pendingException();
          const key = crypto.randomUUID();
          const response = await decide(
            decision,
            id,
            { decisionReason },
            owner,
            key
          );

          expect(response.status).toBe(400);
          expect(JSON.stringify(response.body)).toContain(
            "decisionReason must be a string or null."
          );
          expect(await exceptionRow(id)).toEqual({
            status: "pending",
            reason: null
          });

          // The key is not used up: the corrected request goes through.
          const corrected = { decisionReason: "Agreed." };
          expect(
            (await decide(decision, id, corrected, owner, key)).status
          ).toBe(200);
          expect((await exceptionRow(id)).reason).toBe("Agreed.");
        }
      );

      test.each<[object | undefined]>([
        [undefined],
        [{}],
        [{ decisionReason: null }]
      ])("needs no reason: %j", async (body) => {
        const id = await pendingException();

        expect((await decide(decision, id, body)).status).toBe(200);
        expect((await exceptionRow(id)).reason).toBeNull();
      });

      test("does not tell a caller without the permission which field is wrong", async () => {
        const id = await pendingException();
        const response = await decide(
          decision,
          id,
          { decisionReason: 7 },
          colleague
        );

        expect(response.status).toBe(403);
        expect(JSON.stringify(response.body)).not.toContain("decisionReason");
      });
    }
  );

  const MODERATION: Record<string, APIRoute> = {
    archive: archiveComment as APIRoute,
    delete: deleteComment as APIRoute,
    moderate: moderateComment as APIRoute,
    restore: restoreComment as APIRoute,
    "bulk-moderate": moderateComments as APIRoute
  };
  /** Of a comment that does not exist: 404 means that the fields are right. */
  const judge = (action: string, fields: object) => {
    const id = crypto.randomUUID();
    const many = action === "bulk-moderate";

    return invoke<{ data: { skipped: object[] } }>(MODERATION[action]!, {
      method: "POST",
      path: `/api/v1/comments/admin/${many ? action : `${id}/${action}`}`,
      params: many ? {} : { id },
      headers: { ...owner, "idempotency-key": crypto.randomUUID() },
      body: {
        decision: "approve",
        ...(many && { commentIds: [id] }),
        ...fields
      },
      locals: { correlationId: crypto.randomUUID() }
    });
  };

  test.each<[string, string, unknown]>([
    ["archive", "note", 7],
    ["delete", "note", ["late"]],
    ["restore", "note", true],
    ["moderate", "note", 7],
    ["moderate", "reasonCode", 7],
    ["bulk-moderate", "reasonCode", { a: "b" }]
  ])("%s a comment refuses %s %j", async (action, field, value) => {
    const response = await judge(action, { [field]: value });

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(
      `${field} must be a string or null.`
    );
  });

  test.each(["archive", "delete", "restore", "moderate"])(
    "%s a comment needs no note and no reason",
    async (action) => {
      for (const fields of [{}, { note: null, reasonCode: null }])
        expect((await judge(action, fields)).status).toBe(404);
    }
  );

  test("bulk-moderate takes null for the reason", async () => {
    const { body, status } = await judge("bulk-moderate", { reasonCode: null });

    expect(status).toBe(200);
    expect(body.data.skipped).toHaveLength(1);
  });

  const identify = async (isPrimary: unknown, caller = owner) => {
    const [profile] = await getHandlerAdminSql()`
      SELECT id FROM awcms_profiles WHERE display_name = 'Colleague'
    `;
    const response = await invoke(addIdentifier, {
      method: "POST",
      path: `/api/v1/profiles/${profile.id}/identifiers`,
      params: { id: profile.id },
      headers: caller,
      body: {
        identifierType: "email",
        value: "second@example.com",
        isPrimary
      },
      locals: { correlationId: crypto.randomUUID() }
    });

    return { profile, response };
  };

  test.each(["true", 1, null])(
    "an identifier is not added with isPrimary %j",
    async (isPrimary) => {
      const { profile, response } = await identify(isPrimary);
      const [row] = await getHandlerAdminSql()`
        SELECT count(*)::int AS rows FROM awcms_profile_identifiers
        WHERE profile_id = ${profile.id}
      `;

      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain(
        "isPrimary must be a boolean."
      );
      expect(row.rows).toBe(0);
    }
  );

  const sidebar = "/api/v1/tenant/navigation/sidebar";
  const arrange = (body: object, caller = owner) =>
    invoke(saveSidebar as APIRoute, {
      method: "PUT",
      path: sidebar,
      routePattern: sidebar,
      headers: caller,
      body,
      locals: { correlationId: crypto.randomUUID() }
    });
  const arrangement = async () => {
    const response = await invoke<{
      data: { arrangement: { types: object[]; items: object[] } };
    }>(readSidebar as APIRoute, {
      path: sidebar,
      routePattern: sidebar,
      headers: owner,
      locals: { correlationId: crypto.randomUUID() }
    });

    return response.body.data.arrangement;
  };

  // PostgreSQL has no text with this character. Whether it is a value or a key,
  // in a field that may be left out or not, the answer is the same.
  test.each<[string, () => Promise<{ status: number; body: unknown }>]>([
    ["evaluation, module", () => evaluate({ moduleKey: "a\0b" })],
    ["evaluation, resource type", () => evaluate({ resourceType: "a\0b" })],
    ["evaluation, key", () => evaluate({ resourceAttributes: { "a\0b": 1 } })],
    ["simulation", () => simulate({ subject: { roles: ["editor", "a\0b"] } })],
    ["policy", () => post("policy", { description: "a\0b" })],
    ["legal hold", () => post("hold", { reason: "Long enough, but a\0b" })],
    ["assignment", () => post("assignment", { reason: "a\0b" })],
    // Half of a surrogate pair: an error in jsonb, another character in text.
    [
      "evaluation, half a pair in a key",
      () => evaluate({ resourceAttributes: { "\ud83d": 1 } })
    ],
    ["policy, half a pair", () => post("policy", { description: "\ude00" })],
    ["assignment, half", () => post("assignment", { reason: "a\ud83d" })],
    [
      "sidebar",
      () =>
        arrange({
          types: [{ typeKey: "content", position: 1, labelOverride: "a\0b" }],
          items: []
        })
    ]
  ])("a character that cannot be stored is refused: %s", async (_, request) => {
    const response = await request();

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: "VALIDATION_ERROR",
        message: "The request holds a character that cannot be stored."
      }
    });
  });

  test("a caller without the permission gets 403 for it", async () => {
    for (const response of [
      await post("policy", { description: "a\0b" }, colleague),
      await arrange({ types: [], items: [], note: "a\0b" }, colleague)
    ]) {
      expect(response.status).toBe(403);
    }
  });

  test.each<[string, object | string | null, string]>([
    ["types", { labelOverride: 7 }, "labelOverride must be a string or null."],
    ["types", { position: "1" }, "position must be an integer"],
    ["types", { position: null }, "position must be an integer"],
    ["types", { position: 1.5 }, "position must be an integer"],
    ["types", { position: 2 ** 31 }, "position must be an integer"],
    ["types", { hidden: "true" }, "hidden must be a boolean."],
    ["types", { hidden: null }, "hidden must be a boolean."],
    ["types", { typeKey: 7 }, "typeKey must be a string."],
    ["types", "content", "types[0] must be an object."],
    ["types", null, "types[0] must be an object."],
    ["items", { entryKey: 7 }, "entryKey must be a string."],
    ["items", { typeKey: 7 }, "typeKey must be a string or null."],
    ["items", { labelOverride: 7 }, "labelOverride must be a string or null."],
    ["items", { position: "1" }, "position must be an integer"],
    ["items", { position: null }, "position must be an integer"],
    ["items", { hidden: 1 }, "hidden must be a boolean."],
    ["items", ["entry"], "items[0] must be an object."]
  ])("the sidebar is not saved with %s %j", async (list, row, message) => {
    const key = list === "types" ? { typeKey: "content" } : { entryKey: "x" };
    const saved = { types: [], items: [], [list]: [{ ...key, position: 3 }] };
    expect((await arrange(saved)).status).toBe(200);
    const before = await arrangement();

    const wrong =
      typeof row === "object" && row !== null && !Array.isArray(row)
        ? { ...key, ...row }
        : row;
    const response = await arrange({ types: [], items: [], [list]: [wrong] });

    expect(response.status).toBe(400);
    const text = JSON.stringify(response.body);
    expect(text).toContain(message);
    expect(text).toContain(`"field":"${list}[0]`);
    expect(await arrangement()).toEqual(before);
  });

  test("a caller without the permission does not learn which field of an identifier or a sidebar row is wrong", async () => {
    const wrong = { typeKey: "content", position: 1, hidden: "true" };

    for (const [response, field] of [
      [(await identify("true", colleague)).response, "isPrimary"],
      [await arrange({ types: [wrong], items: [] }, colleague), "hidden"]
    ] as const) {
      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain(field);
    }
  });

  test("a sidebar row keeps the defaults of the fields that it leaves out", async () => {
    const response = await arrange({
      types: [{ typeKey: "content" }],
      items: [{ entryKey: "x", typeKey: null, labelOverride: null }]
    });

    expect(response.status).toBe(200);
    expect(await arrangement()).toEqual({
      types: [
        { typeKey: "content", labelOverride: null, position: 0, hidden: false }
      ],
      items: [
        {
          entryKey: "x",
          typeKey: null,
          labelOverride: null,
          position: 0,
          hidden: false
        }
      ]
    });
  });

  const providers = "/api/v1/auth/sso-providers";
  const newProvider = () => ({
    providerKey: `okta-${crypto.randomUUID()}`,
    displayName: "Okta",
    issuerUrl: "https://okta.example.com",
    clientId: "abc",
    clientSecretEnvVar: "AUTH_SSO_CLIENT_SECRET_OKTA"
  });
  const addProvider = (body: object, caller = owner) =>
    invoke<{ data: { id: string } }>(createProvider as APIRoute, {
      method: "POST",
      path: providers,
      routePattern: providers,
      headers: caller,
      body,
      locals: { correlationId: crypto.randomUUID() }
    });
  const editProvider = (id: string, body: object, caller = owner) =>
    invoke(changeProvider as APIRoute, {
      method: "PATCH",
      path: `${providers}/${id}`,
      routePattern: `${providers}/[id]`,
      params: { id },
      headers: caller,
      body,
      locals: { correlationId: crypto.randomUUID() }
    });
  const providerRows = async () =>
    (await getHandlerAdminSql()`
      SELECT to_jsonb(p) AS provider FROM awcms_auth_providers p
    `) as { provider: object }[];

  test("an SSO provider is neither created nor changed with a wrong secret", async () => {
    const { id } = (await addProvider(newProvider())).body.data;
    const before = await providerRows();

    for (const field of ["clientSecret", "clientSecretEnvVar"]) {
      const wrong = { [field]: ["not-to-be-echoed"] };

      for (const response of [
        await addProvider({ ...newProvider(), ...wrong }),
        await editProvider(id, wrong)
      ]) {
        const answer = JSON.stringify(response.body);

        expect(response.status).toBe(400);
        expect(answer).toContain(`${field} must be a string or null.`);
        expect(answer).not.toContain("not-to-be-echoed");
      }
    }
    expect(await providerRows()).toEqual(before);
  });

  test.each([
    ["scopes", 7, "scopes must be a string or null."],
    ["enabled", "yes", "enabled must be a boolean."]
  ])(
    "an SSO provider is not created with a wrong %s",
    async (field, value, text) => {
      const before = await providerRows();
      const response = await addProvider({ ...newProvider(), [field]: value });

      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain(text);
      expect(await providerRows()).toEqual(before);
    }
  );

  test("an SSO provider takes null for scopes and enabled", async () => {
    const sent = newProvider();
    const response = await addProvider({
      ...sent,
      scopes: null,
      enabled: null
    });

    expect(response.status).toBe(200);
    expect(await providerRows()).toContainEqual({
      provider: expect.objectContaining({
        provider_key: sent.providerKey,
        scopes: "openid email profile",
        enabled: false
      })
    });
  });

  test("the SSO routes do not tell a caller without the permission which field is wrong", async () => {
    const { id } = (await addProvider(newProvider())).body.data;

    for (const response of [
      await addProvider({ ...newProvider(), clientSecret: 7 }, colleague),
      await editProvider(id, { clientSecret: 7 }, colleague)
    ]) {
      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain("clientSecret");
    }
  });

  test("a policy cannot be sent back as the API returned it", async () => {
    const record = created((await post("policy", {})).body) as { id: string };
    const response = await replace(record.id, record);

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain("Unknown field: id.");
  });

  test.each(["assignment", "exception", "hold", "import", "policy"])(
    "%s does not tell a caller without the permission which field is wrong",
    async (name) => {
      const response = await post(name, { effectiveUntil: 7 }, colleague);

      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain("effectiveUntil");
    }
  );

  test.each(["assignment", "exception", "hold", "import"])(
    "%s looks up the key before it looks at the fields",
    async (name) => {
      const key = crypto.randomUUID();
      const first = await post(name, {}, owner, key);
      const second = await post(name, { effectiveUntil: 7 }, owner, key);

      expect(first.status).toBe(200);
      expect(second.status).toBe(409);
    }
  );

  test("an import that was done keeps its answer, and is not done again", async () => {
    const key = crypto.randomUUID();
    const rules = valid.import!();
    const first = await post("import", rules, owner, key);
    const before = await stored("import");
    const again = await post(
      "import",
      { ...rules, dryRun: "true" },
      owner,
      key
    );

    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await stored("import")).toBe(before);
  });

  test.each(["assignment", "exception", "hold", "policy"])(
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
    ["hold", { descriptorKey: null, endsAt: null }],
    ["policy", { description: null, moduleKey: null, isActive: false }]
  ])("%s reads null as not sent", async (name, kept) => {
    const nothing = Object.fromEntries(
      Object.keys(optional[name]!).map((field) => [field, null])
    );
    const { body, status } = await post(name, nothing);

    expect(status).toBe(200);
    expect(created(body)).toMatchObject(kept);
  });

  test.each<[object, number]>([
    [{ dryRun: true }, 0],
    [{ dryRun: false }, 1],
    [{ dryRun: null }, 1],
    [{}, 1]
  ])("import with %j stores %i rules", async (fields, rules) => {
    const before = await stored("import");
    const { status } = await post("import", fields);

    expect(status).toBe(200);
    expect((await stored("import")) - before).toBe(rules);
  });
});
