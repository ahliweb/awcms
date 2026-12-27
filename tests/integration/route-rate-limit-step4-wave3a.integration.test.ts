/**
 * ADR-0193 migration step 4, wave 3a (the access-control family: access, roles,
 * users, abac, identity), driven through the REAL route handlers against a real
 * PostgreSQL (WORLD-2 of the harness).
 *
 * What this pins:
 *
 * - Machine credentials (ADR-0092, issue #2184). The old hand-rolled openings
 *   passed no client address, so every write-class credential was refused by
 *   accident; the route factory passes the address. Every migrated write route
 *   declares `machineWrite: "refuse"`, so a write-class credential inside its
 *   CIDR is refused by the access guard: 403 ACCESS_DENIED, a DENY row with the
 *   ADR-0092 sentinel, no allow row, nothing written. A read-only credential
 *   keeps reading what it could read before (the migrated GET routes).
 * - The unchanged behavior the move must not disturb: a handler-caught 409
 *   still commits (the self-assignment refusal row of ADR-0191 persists),
 *   validation answers still come after the permission answer, duplicates
 *   still answer 409.
 * - The limiter: a migrated route is charged its class budget in enforce mode,
 *   a request the guard denies never charges, a refused request leaves no
 *   idempotency row, and report mode refuses nothing.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";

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
  generateMachineCredentialToken,
  hashMachineCredentialToken
} from "../../src/lib/auth/machine-credential-token";
import { toPostgresTextArray } from "../../src/modules/identity-access/application/machine-credential-directory";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  GET as listRoles,
  POST as createRole
} from "../../src/pages/api/v1/roles/index";
import {
  DELETE as deleteRole,
  PATCH as patchRole
} from "../../src/pages/api/v1/roles/[id]";
import {
  DELETE as revokeRolePermission,
  POST as grantRolePermission
} from "../../src/pages/api/v1/roles/[id]/permissions";
import { POST as restoreRole } from "../../src/pages/api/v1/roles/[id]/restore";
import { GET as listUsers } from "../../src/pages/api/v1/users/index";
import { PATCH as patchUser } from "../../src/pages/api/v1/users/[id]";
import {
  DELETE as unassignRole,
  POST as assignRole
} from "../../src/pages/api/v1/access/assignments";
import { GET as listPermissionCatalog } from "../../src/pages/api/v1/access/modules";
import {
  GET as listAccessPolicies,
  POST as createAccessPolicy
} from "../../src/pages/api/v1/access/policies/index";
import { PUT as putAccessPolicy } from "../../src/pages/api/v1/access/policies/[id]";
import { POST as disableAccessPolicy } from "../../src/pages/api/v1/access/policies/[id]/disable";
import { POST as enableAccessPolicy } from "../../src/pages/api/v1/access/policies/[id]/enable";
import { POST as simulateAccessPolicy } from "../../src/pages/api/v1/access/policies/simulate";
import {
  GET as listAbacPolicies,
  POST as createAbacPolicy
} from "../../src/pages/api/v1/abac/policies/index";
import { PATCH as patchAbacPolicy } from "../../src/pages/api/v1/abac/policies/[id]";
import {
  GET as listBusinessScopeAssignments,
  POST as createBusinessScopeAssignment
} from "../../src/pages/api/v1/identity/business-scope/assignments/index";
import { POST as revokeBusinessScopeAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/[id]/revoke";
import { GET as listConflicts } from "../../src/pages/api/v1/identity/business-scope/conflicts/index";
import {
  GET as listExceptions,
  POST as createException
} from "../../src/pages/api/v1/identity/business-scope/exceptions/index";
import { POST as approveException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/approve";
import { POST as rejectException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/reject";
import { POST as revokeException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/revoke";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const SENTINEL = "machine_credential_write_forbidden";
const ID = "00000000-0000-4000-8000-0000000000dd";

let tenantId = "";
let ownerToken = "";
let ownerUserId = "";
let noRoleToken = "";
let targetUserId = "";
let officeId = "";
let writerToken = "";
let writerCredentialId = "";
let readerToken = "";

const suite = integrationEnabled ? describe : describe.skip;
let ready = false;
const admin = () => getHandlerAdminSql();

type Failure = { error?: { code: string; message?: string } };

function call(
  handler: Parameters<typeof invoke>[0],
  method: string,
  routePattern: string,
  token: string,
  body?: unknown,
  params?: Record<string, string>,
  key?: string,
  query = ""
) {
  return invoke<Failure & { data?: Record<string, unknown> }>(handler, {
    method,
    path:
      routePattern.replace(/\[(\w+)\]/g, (_m, name: string) =>
        encodeURIComponent(params?.[name] ?? name)
      ) + query,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      ...(key ? { "idempotency-key": key } : {})
    },
    body,
    params,
    routePattern,
    locals: { correlationId: crypto.randomUUID() }
  });
}

const ENV_NAMES = [
  "ROUTE_RATE_LIMIT_MODE",
  "ROUTE_WRITE_RATE_LIMIT_MAX",
  "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX"
] as const;
const savedEnv = Object.fromEntries(
  ENV_NAMES.map((name) => [name, process.env[name]])
);

function restoreEnv(): void {
  for (const name of ENV_NAMES) {
    const value = savedEnv[name];

    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const count = async (sqlText: string): Promise<number> =>
  (
    (await admin().unsafe(sqlText)) as {
      n: number;
    }[]
  )[0]!.n;

/** Every table a refused write could have touched, in one comparable number. */
async function writeFootprint(): Promise<string> {
  const parts = await Promise.all(
    [
      "awcms_audit_events",
      "awcms_roles",
      "awcms_role_permissions",
      "awcms_abac_policies",
      "awcms_business_scope_assignments",
      "awcms_sod_conflict_exceptions",
      "awcms_idempotency_keys"
    ].map(
      async (table) =>
        `${table}=${await count(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = '${tenantId}'`)}`
    )
  );

  return parts.join(" ");
}

async function newRole(code: string): Promise<string> {
  const created = await call(createRole, "POST", "/api/v1/roles", ownerToken, {
    roleCode: code,
    roleName: `Role ${code}`
  });

  expect(created.status).toBe(201);

  return (created.body.data as { id: string }).id;
}

async function seedCredential(
  name: string,
  keys: readonly string[],
  writeActions: readonly string[],
  cidrs: readonly string[]
): Promise<{ token: string; id: string }> {
  const token = generateMachineCredentialToken(tenantId);
  const rows = (await admin()`
    INSERT INTO awcms_machine_credentials
      (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
       allowed_write_actions, allowed_ip_cidrs, expires_at,
       created_by_tenant_user_id)
    VALUES (
      ${tenantId}, ${ownerUserId}, ${name},
      ${hashMachineCredentialToken(token)},
      ${toPostgresTextArray(keys)}::text[],
      ${toPostgresTextArray(writeActions)}::text[],
      ${toPostgresTextArray(cidrs)}::text[],
      now() + interval '7 days', ${ownerUserId}
    ) RETURNING id
  `) as { id: string }[];

  return { token, id: rows[0]!.id };
}

/** Every route guard of the wave, so the credentials can hold exactly what a refusal needs. */
const GUARD_KEYS = [
  "identity_access.access_control.read",
  "identity_access.access_control.configure",
  "identity_access.access_control.assign",
  "identity_access.abac_policies.read",
  "identity_access.abac_policies.configure",
  "identity_access.abac_policies.analyze",
  "identity_access.business_scope_assignments.read",
  "identity_access.business_scope_assignments.create",
  "identity_access.business_scope_assignments.revoke",
  "identity_access.business_scope_conflicts.read",
  "identity_access.business_scope_exceptions.read",
  "identity_access.business_scope_exceptions.create",
  "identity_access.business_scope_exceptions.approve",
  "identity_access.business_scope_exceptions.reject",
  "identity_access.business_scope_exceptions.revoke"
];

suite(
  "the access-control family on the route factory (ADR-0193 step 4, wave 3a)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "w3a-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "W3a Co",
            tenantCode: "w3a-co",
            officeCode: "hq",
            officeName: "HQ",
            ownerLoginIdentifier: loginIdentifier,
            ownerPassword: OWNER_PASSWORD,
            ownerDisplayName: "Owner"
          }
        }
      );

      tenantId = setup.body.data.tenantId;

      const login = await invoke<{ data: { token: string } }>(authLogin, {
        method: "POST",
        path: "/api/v1/auth/login",
        headers: {
          "content-type": "application/json",
          "x-awcms-tenant-id": tenantId
        },
        body: { loginIdentifier, password: OWNER_PASSWORD },
        cookies: createCookieJar()
      });

      ownerToken = login.body.data.token;

      const sql = admin();
      const owner = (await sql`
        SELECT tu.id FROM awcms_tenant_users tu
        JOIN awcms_identities i ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
        WHERE tu.tenant_id = ${tenantId} AND i.login_identifier = ${loginIdentifier}
      `) as { id: string }[];

      ownerUserId = owner[0]!.id;

      const office = (await sql`
        SELECT id FROM awcms_offices WHERE tenant_id = ${tenantId} LIMIT 1
      `) as { id: string }[];

      officeId = office[0]!.id;

      // A person with a live session and NO role: every guarded route denies,
      // and it is the subject the session-control tests assign roles to.
      const profile = (await sql`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId}, 'person', 'No role') RETURNING id
      `) as { id: string }[];
      const identity = (await sql`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenantId}, ${profile[0]!.id}, 'w3a-norole@example.com', 'x') RETURNING id
      `) as { id: string }[];
      const target = (await sql`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
      `) as { id: string }[];

      targetUserId = target[0]!.id;
      noRoleToken = generateSessionToken();

      await sql`
        INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
        VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
      `;

      // A write-class credential inside its CIDR holding every guard of the
      // wave, so a refusal can only come from the machine-credential gate.
      const writer = await seedCredential(
        "wave3a writer",
        GUARD_KEYS,
        ["create", "update"],
        ["127.0.0.0/8", "::1/128"]
      );

      writerToken = writer.token;
      writerCredentialId = writer.id;

      // The ADR-0049 read-only class: no write actions, no CIDR.
      readerToken = (await seedCredential("wave3a reader", GUARD_KEYS, [], []))
        .token;
    });

    afterEach(() => {
      restoreEnv();
      resetRateLimitForTests();
    });

    afterAll(async () => {
      restoreEnv();
      await teardownHandlerDatabase();
    });

    test("a write-class machine credential inside its CIDR is refused by the guard on every migrated write route, with a deny row and nothing written", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const before = await writeFootprint();

      // [handler, method, pattern, body, params, guard]
      const routes: ReadonlyArray<
        readonly [
          Parameters<typeof invoke>[0],
          string,
          string,
          unknown,
          Record<string, string> | undefined,
          string
        ]
      > = [
        // roles
        [
          createRole,
          "POST",
          "/api/v1/roles",
          { roleCode: "w3a_machine", roleName: "M" },
          undefined,
          "access_control.configure"
        ],
        [
          patchRole,
          "PATCH",
          "/api/v1/roles/[id]",
          { roleName: "x" },
          { id: ID },
          "access_control.configure"
        ],
        [
          deleteRole,
          "DELETE",
          "/api/v1/roles/[id]",
          {},
          { id: ID },
          "access_control.configure"
        ],
        [
          restoreRole,
          "POST",
          "/api/v1/roles/[id]/restore",
          undefined,
          { id: ID },
          "access_control.configure"
        ],
        [
          grantRolePermission,
          "POST",
          "/api/v1/roles/[id]/permissions",
          { permissionId: ID },
          { id: ID },
          "access_control.configure"
        ],
        [
          revokeRolePermission,
          "DELETE",
          "/api/v1/roles/[id]/permissions",
          { permissionId: ID },
          { id: ID },
          "access_control.configure"
        ],
        // users
        [
          patchUser,
          "PATCH",
          "/api/v1/users/[id]",
          { status: "inactive" },
          { id: targetUserId },
          "access_control.configure"
        ],
        // access
        [
          assignRole,
          "POST",
          "/api/v1/access/assignments",
          { tenantUserId: targetUserId, roleId: ID },
          undefined,
          "access_control.assign"
        ],
        [
          unassignRole,
          "DELETE",
          "/api/v1/access/assignments",
          { tenantUserId: targetUserId, roleId: ID },
          undefined,
          "access_control.assign"
        ],
        [
          createAccessPolicy,
          "POST",
          "/api/v1/access/policies",
          { policyCode: "w3a.machine", effect: "deny" },
          undefined,
          "abac_policies.configure"
        ],
        [
          putAccessPolicy,
          "PUT",
          "/api/v1/access/policies/[id]",
          { policyCode: "w3a.machine", effect: "deny" },
          { id: ID },
          "abac_policies.configure"
        ],
        [
          disableAccessPolicy,
          "POST",
          "/api/v1/access/policies/[id]/disable",
          undefined,
          { id: ID },
          "abac_policies.configure"
        ],
        [
          enableAccessPolicy,
          "POST",
          "/api/v1/access/policies/[id]/enable",
          undefined,
          { id: ID },
          "abac_policies.configure"
        ],
        [
          simulateAccessPolicy,
          "POST",
          "/api/v1/access/policies/simulate",
          {},
          undefined,
          "abac_policies.analyze"
        ],
        // abac
        [
          createAbacPolicy,
          "POST",
          "/api/v1/abac/policies",
          { policyCode: "w3a.flat", effect: "deny" },
          undefined,
          "access_control.configure"
        ],
        [
          patchAbacPolicy,
          "PATCH",
          "/api/v1/abac/policies/[id]",
          { effect: "deny" },
          { id: ID },
          "access_control.configure"
        ],
        // identity (business scope)
        [
          createBusinessScopeAssignment,
          "POST",
          "/api/v1/identity/business-scope/assignments",
          {
            tenantUserId: targetUserId,
            scopeType: "office",
            scopeId: officeId
          },
          undefined,
          "business_scope_assignments.create"
        ],
        [
          revokeBusinessScopeAssignment,
          "POST",
          "/api/v1/identity/business-scope/assignments/[id]/revoke",
          { revokeReason: "x" },
          { id: ID },
          "business_scope_assignments.revoke"
        ],
        [
          createException,
          "POST",
          "/api/v1/identity/business-scope/exceptions",
          { ruleKey: "x", subjectTenantUserId: targetUserId },
          undefined,
          "business_scope_exceptions.create"
        ],
        [
          approveException,
          "POST",
          "/api/v1/identity/business-scope/exceptions/[id]/approve",
          {},
          { id: ID },
          "business_scope_exceptions.approve"
        ],
        [
          rejectException,
          "POST",
          "/api/v1/identity/business-scope/exceptions/[id]/reject",
          {},
          { id: ID },
          "business_scope_exceptions.reject"
        ],
        [
          revokeException,
          "POST",
          "/api/v1/identity/business-scope/exceptions/[id]/revoke",
          { revokeReason: "x" },
          { id: ID },
          "business_scope_exceptions.revoke"
        ]
      ];

      for (const [handler, method, pattern, body, params, guard] of routes) {
        const refused = await call(
          handler,
          method,
          pattern,
          writerToken,
          body,
          params,
          `w3a-machine-${Math.random().toString(36).slice(2)}`
        );

        expect(`${method} ${pattern}: ${refused.status}`).toBe(
          `${method} ${pattern}: 403`
        );
        expect(refused.body.error?.code).toBe("ACCESS_DENIED");

        const [activity, action] = guard.split(".");
        const rows = (await admin()`
          SELECT decision, matched_policy
          FROM awcms_abac_decision_logs
          WHERE tenant_id = ${tenantId}
            AND machine_credential_id = ${writerCredentialId}
            AND module_key = 'identity_access'
            AND activity_code = ${activity!}
            AND action = ${action!}
        `) as { decision: string; matched_policy: string }[];

        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.decision === "deny")).toBe(true);
        expect(rows.every((row) => row.matched_policy === SENTINEL)).toBe(true);
      }

      // No allow row for the credential anywhere, and not one row written by a
      // handler (audit events, roles, grants, policies, assignments,
      // exceptions, idempotency records are all unchanged).
      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_abac_decision_logs WHERE tenant_id = '${tenantId}' AND machine_credential_id = '${writerCredentialId}' AND decision = 'allow'`
        )
      ).toBe(0);
      expect(await writeFootprint()).toBe(before);
    });

    test("a read-only machine credential still reads what it could read before (the migrated GET routes), and is still refused on a write route", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const reads: ReadonlyArray<
        readonly [Parameters<typeof invoke>[0], string, Record<string, string>?]
      > = [
        [listRoles, "/api/v1/roles"],
        [listUsers, "/api/v1/users"],
        [listPermissionCatalog, "/api/v1/access/modules"],
        [listAccessPolicies, "/api/v1/access/policies"],
        [listAbacPolicies, "/api/v1/abac/policies"],
        [
          listBusinessScopeAssignments,
          "/api/v1/identity/business-scope/assignments"
        ],
        [listConflicts, "/api/v1/identity/business-scope/conflicts"],
        [listExceptions, "/api/v1/identity/business-scope/exceptions"]
      ];

      for (const [handler, pattern] of reads) {
        const read = await call(handler, "GET", pattern, readerToken);

        expect(`GET ${pattern}: ${read.status}`).toBe(`GET ${pattern}: 200`);
      }

      const refused = await call(
        createRole,
        "POST",
        "/api/v1/roles",
        readerToken,
        { roleCode: "w3a_reader", roleName: "R" }
      );

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("ACCESS_DENIED");
      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_roles WHERE tenant_id = '${tenantId}' AND role_code = 'w3a_reader'`
        )
      ).toBe(0);
    });

    test("session control: the migrated routes still do their work, and the moved checks answer in the same order", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      // Create a role; a repeat is the route's own 409, committed on a normal
      // return.
      const roleId = await newRole("w3a_roles_1");
      const dup = await call(createRole, "POST", "/api/v1/roles", ownerToken, {
        roleCode: "w3a_roles_1",
        roleName: "Again"
      });

      expect(dup.status).toBe(409);
      expect(dup.body.error?.code).toBe("ROLE_CODE_ALREADY_EXISTS");

      // Validation answers AFTER the permission answer: the owner learns what
      // is wrong, a caller with no role learns nothing.
      const invalid = await call(
        createRole,
        "POST",
        "/api/v1/roles",
        ownerToken,
        { roleCode: "" }
      );

      expect(invalid.status).toBe(400);
      expect(invalid.body.error?.code).toBe("VALIDATION_ERROR");
      expect(
        (
          await call(createRole, "POST", "/api/v1/roles", noRoleToken, {
            roleCode: ""
          })
        ).status
      ).toBe(403);

      // A list answers its own 400 only after the permission answer too.
      expect(
        (
          await call(
            listRoles,
            "GET",
            "/api/v1/roles",
            ownerToken,
            undefined,
            undefined,
            undefined,
            "?cursor=not-a-cursor"
          )
        ).status
      ).toBe(400);
      expect(
        (
          await call(
            listRoles,
            "GET",
            "/api/v1/roles",
            noRoleToken,
            undefined,
            undefined,
            undefined,
            "?cursor=not-a-cursor"
          )
        ).status
      ).toBe(403);

      // Rename, grant a permission, assign to the target, unassign, soft
      // delete, restore.
      expect(
        (
          await call(
            patchRole,
            "PATCH",
            "/api/v1/roles/[id]",
            ownerToken,
            { roleName: "Renamed" },
            { id: roleId }
          )
        ).status
      ).toBe(200);

      const permission = (await admin()`
        SELECT id FROM awcms_permissions
        WHERE module_key = 'email' AND activity_code = 'template' AND action = 'read'
      `) as { id: string }[];

      expect(
        (
          await call(
            grantRolePermission,
            "POST",
            "/api/v1/roles/[id]/permissions",
            ownerToken,
            { permissionId: permission[0]!.id },
            { id: roleId }
          )
        ).status
      ).toBe(200);

      const assigned = await call(
        assignRole,
        "POST",
        "/api/v1/access/assignments",
        ownerToken,
        { tenantUserId: targetUserId, roleId }
      );

      expect(assigned.status).toBe(200);

      const repeat = await call(
        assignRole,
        "POST",
        "/api/v1/access/assignments",
        ownerToken,
        { tenantUserId: targetUserId, roleId }
      );

      expect(repeat.status).toBe(409);
      expect(repeat.body.error?.code).toBe("ASSIGNMENT_ALREADY_EXISTS");

      expect(
        (
          await call(
            unassignRole,
            "DELETE",
            "/api/v1/access/assignments",
            ownerToken,
            { tenantUserId: targetUserId, roleId }
          )
        ).status
      ).toBe(200);
      expect(
        (
          await call(
            revokeRolePermission,
            "DELETE",
            "/api/v1/roles/[id]/permissions",
            ownerToken,
            { permissionId: permission[0]!.id },
            { id: roleId }
          )
        ).status
      ).toBe(200);
      expect(
        (
          await call(
            deleteRole,
            "DELETE",
            "/api/v1/roles/[id]",
            ownerToken,
            {},
            { id: roleId }
          )
        ).status
      ).toBe(200);
      expect(
        (
          await call(
            restoreRole,
            "POST",
            "/api/v1/roles/[id]/restore",
            ownerToken,
            undefined,
            { id: roleId }
          )
        ).status
      ).toBe(200);

      // Users: deactivate and re-activate the target; unknown id is a 404.
      expect(
        (
          await call(
            patchUser,
            "PATCH",
            "/api/v1/users/[id]",
            ownerToken,
            { status: "inactive" },
            { id: targetUserId }
          )
        ).status
      ).toBe(200);
      expect(
        (
          await call(
            patchUser,
            "PATCH",
            "/api/v1/users/[id]",
            ownerToken,
            { status: "active" },
            { id: targetUserId }
          )
        ).status
      ).toBe(200);
      expect(
        (
          await call(
            patchUser,
            "PATCH",
            "/api/v1/users/[id]",
            ownerToken,
            { status: "inactive" },
            { id: ID }
          )
        ).status
      ).toBe(404);

      // Deactivating a person ends their sessions (the route's own behavior);
      // the later tests use this person as the no-permission caller, so put
      // the session back.
      await admin()`
        UPDATE awcms_sessions SET revoked_at = NULL
        WHERE tenant_id = ${tenantId}
          AND token_hash = ${hashSessionToken(noRoleToken)}
      `;

      // The flat ABAC surface still creates (201) and answers 409 on a repeat.
      const flat = await call(
        createAbacPolicy,
        "POST",
        "/api/v1/abac/policies",
        ownerToken,
        { policyCode: "w3a.flat.control", effect: "deny" }
      );

      expect(flat.status).toBe(201);

      const flatId = (flat.body.data as { id: string }).id;

      expect(
        (
          await call(
            createAbacPolicy,
            "POST",
            "/api/v1/abac/policies",
            ownerToken,
            { policyCode: "w3a.flat.control", effect: "deny" }
          )
        ).status
      ).toBe(409);
      expect(
        (
          await call(
            patchAbacPolicy,
            "PATCH",
            "/api/v1/abac/policies/[id]",
            ownerToken,
            { description: "changed" },
            { id: flatId }
          )
        ).status
      ).toBe(200);
    });

    test("a self-assignment refusal is still the route's own 409 and its audit row still commits (ADR-0191 section 3)", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const roleId = await newRole("w3a_self_1");
      const before = await count(
        `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}' AND action = 'grant_self_assign_refused'`
      );

      const refused = await call(
        assignRole,
        "POST",
        "/api/v1/access/assignments",
        ownerToken,
        { tenantUserId: ownerUserId, roleId }
      );

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("SELF_ASSIGN_DENIED");
      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}' AND action = 'grant_self_assign_refused'`
        )
      ).toBe(before + 1);
    });

    test("the idempotent routes keep their order: permission, then Idempotency-Key, then validation, then replay", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const roleId = await newRole("w3a_scope_1");
      const body = {
        tenantUserId: targetUserId,
        roleId,
        scopeType: "office",
        scopeId: officeId,
        reason: "w3a"
      };

      // A caller with no role is refused before the header is looked at.
      expect(
        (
          await call(
            createBusinessScopeAssignment,
            "POST",
            "/api/v1/identity/business-scope/assignments",
            noRoleToken,
            body
          )
        ).status
      ).toBe(403);

      const missing = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        body
      );

      expect(missing.status).toBe(400);
      expect(missing.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");

      const first = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        body,
        undefined,
        "w3a-scope-1"
      );

      expect(first.status).toBe(200);

      // The same key and body replays the stored answer; a different body
      // under the same key is a conflict.
      const replay = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        body,
        undefined,
        "w3a-scope-1"
      );

      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);

      const conflict = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        { ...body, reason: "other" },
        undefined,
        "w3a-scope-1"
      );

      expect(conflict.status).toBe(409);
      expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");

      // Self grant stays the route's own refusal.
      const selfGrant = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        { ...body, tenantUserId: ownerUserId },
        undefined,
        "w3a-scope-self"
      );

      expect(selfGrant.status).toBe(403);
      expect(selfGrant.body.error?.code).toBe("SELF_GRANT_DENIED");
    });

    test("write: a migrated route has the default write budget, and a denied request never charges", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      const run = (token: string) =>
        call(createRole, "POST", "/api/v1/roles", token, { roleCode: "" });

      // The caller with no permission is refused 403 and spends nothing, even
      // over the budget.
      for (let i = 0; i < 4; i += 1) {
        expect((await run(noRoleToken)).status).toBe(403);
      }

      expect((await run(ownerToken)).status).toBe(400);
      expect((await run(ownerToken)).status).toBe(400);

      const refused = await run(ownerToken);

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);
    });

    test("sensitive_write: a role grant has the strict class budget, and a refused request leaves no idempotency row", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      const first = await call(
        grantRolePermission,
        "POST",
        "/api/v1/roles/[id]/permissions",
        ownerToken,
        { permissionId: "not-a-uuid" },
        { id: ID }
      );

      expect(first.status).toBe(400);

      const refused = await call(
        grantRolePermission,
        "POST",
        "/api/v1/roles/[id]/permissions",
        ownerToken,
        { permissionId: "not-a-uuid" },
        { id: ID }
      );

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");

      // An idempotent sensitive route: the budget is spent by the first call
      // of THIS route, the refused second one stores nothing.
      resetRateLimitForTests();

      const roleId = await newRole("w3a_budget_1");
      const body = {
        tenantUserId: targetUserId,
        roleId,
        scopeType: "office",
        scopeId: officeId
      };

      const ok = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        body,
        undefined,
        "w3a-budget-ok"
      );

      expect(ok.status).toBe(200);

      const limited = await call(
        createBusinessScopeAssignment,
        "POST",
        "/api/v1/identity/business-scope/assignments",
        ownerToken,
        { ...body, reason: "second" },
        undefined,
        "w3a-budget-refused"
      );

      expect(limited.status).toBe(429);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_idempotency_keys WHERE tenant_id = '${tenantId}' AND idempotency_key = 'w3a-budget-refused'`
        )
      ).toBe(0);
    });

    test("report: nothing is refused, however far over budget", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      for (let i = 0; i < 3; i += 1) {
        expect(
          (
            await call(createRole, "POST", "/api/v1/roles", ownerToken, {
              roleCode: ""
            })
          ).status
        ).toBe(400);
      }
    });
  }
);
