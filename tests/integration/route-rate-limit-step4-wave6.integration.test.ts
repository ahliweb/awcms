/**
 * ADR-0193 migration step 4, wave 6 (the workflow routes), driven through the
 * REAL route handlers against a real PostgreSQL (WORLD-2 of the harness).
 *
 * What this pins:
 *
 * - Machine callers (ADR-0092, issue #2184). Every migrated write route declares
 *   `machineWrite: "refuse"`. `validate` is a read guard on a POST and declares
 *   nothing, so a read-only credential still reaches it, as before.
 * - The order of answers: a refused body or query now comes after the
 *   permission answer.
 * - The limiter: the factory routes and the two helper-limited task routes are
 *   charged in enforce mode, a denied request and a read never charge, and
 *   report mode refuses nothing.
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
import { POST as postNewVersion } from "../../src/pages/api/v1/workflows/definitions/[id]/new-version";
import { POST as postPublish } from "../../src/pages/api/v1/workflows/definitions/[id]/publish";
import { POST as postRetire } from "../../src/pages/api/v1/workflows/definitions/[id]/retire";
import { POST as postValidate } from "../../src/pages/api/v1/workflows/definitions/[id]/validate";
import {
  DELETE as deleteDefinition,
  PUT as putDefinition
} from "../../src/pages/api/v1/workflows/definitions/[id]";
import {
  GET as listDefinitions,
  POST as postDefinition
} from "../../src/pages/api/v1/workflows/definitions/index";
import { POST as postRevoke } from "../../src/pages/api/v1/workflows/delegations/[id]/revoke";
import {
  GET as listDelegations,
  POST as postDelegation
} from "../../src/pages/api/v1/workflows/delegations/index";
import { POST as postCancel } from "../../src/pages/api/v1/workflows/instances/[id]/cancel";
import { POST as postDecision } from "../../src/pages/api/v1/workflows/tasks/[id]/decisions";
import { POST as postForce } from "../../src/pages/api/v1/workflows/tasks/[id]/force-decision";
import { POST as postReassign } from "../../src/pages/api/v1/workflows/tasks/[id]/reassign";
import { GET as listTasks } from "../../src/pages/api/v1/workflows/tasks/index";
// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const SENTINEL = "machine_credential_write_forbidden";
const ID = "00000000-0000-4000-8000-0000000000ee";

let tenantId = "";
let noRoleUserId = "";
let ownerToken = "";
let ownerUserId = "";
let noRoleToken = "";
let writerToken = "";
let writerCredentialId = "";

const suite = integrationEnabled ? describe : describe.skip;
let ready = false;
const admin = () => getHandlerAdminSql();

type Failure = { error?: { code: string; message?: string } };

function call(
  handler: Parameters<typeof invoke>[0],
  method: string,
  path: string,
  token: string,
  body?: unknown,
  key?: string,
  id?: string
) {
  return invoke<Failure & { data?: Record<string, unknown> }>(handler, {
    method,
    path: path.replace("[id]", id ?? ""),
    ...(id ? { params: { id } } : {}),
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      ...(key ? { "idempotency-key": key } : {})
    },
    body,
    routePattern: path,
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

/** Every table a refused write could have touched, in one comparable string. */
async function writeFootprint(): Promise<string> {
  const parts = [];

  for (const table of [
    "awcms_audit_events",
    "awcms_workflow_definitions",
    "awcms_workflow_delegations",
    "awcms_idempotency_keys"
  ]) {
    parts.push(
      `${table}=${await count(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = '${tenantId}'`)}`
    );
  }

  return parts.join(" ");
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

/** Every write guard of the wave, so a refusal can only come from the machine gate. */
const GUARD_KEYS = [
  "workflow.definition.create",
  "workflow.definition.update",
  "workflow.definition.delete",
  "workflow.definition.publish",
  "workflow.definition.retire",
  "workflow.delegation.create",
  "workflow.delegation.revoke",
  "workflow.recovery.cancel",
  "workflow.recovery.reassign"
];

const definitions = "/api/v1/workflows/definitions";
const delegations = "/api/v1/workflows/delegations";
const instances = "/api/v1/workflows/instances";
const tasks = "/api/v1/workflows/tasks";

const graph = () => ({
  startNodeId: "manager",
  nodes: [
    {
      id: "manager",
      type: "approval",
      name: "Manager",
      assigneeTenantUserIds: [ownerUserId],
      quorumRule: "all",
      onApprove: "approved",
      onReject: "rejected"
    },
    { id: "approved", type: "end", outcome: "approved" },
    { id: "rejected", type: "end", outcome: "rejected" }
  ]
});

suite(
  "the workflow routes on the route factory (ADR-0193 step 4, wave 6)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "w6-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "W6 Co",
            tenantCode: "w6-co",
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

      // A person with a live session and NO role: every guarded route denies.
      const profile = (await sql`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', 'No role') RETURNING id
    `) as { id: string }[];
      const identity = (await sql`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenantId}, ${profile[0]!.id}, 'w6-norole@example.com', 'x') RETURNING id
    `) as { id: string }[];

      const member = (await sql`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
    `) as { id: string }[];

      noRoleUserId = member[0]!.id;

      noRoleToken = generateSessionToken();

      await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
    `;

      const writer = await seedCredential(
        "wave6 writer",
        GUARD_KEYS,
        ["create", "update"],
        ["127.0.0.0/8", "::1/128"]
      );

      writerToken = writer.token;
      writerCredentialId = writer.id;
    });

    afterEach(() => {
      restoreEnv();
      resetRateLimitForTests();
    });

    afterAll(async () => {
      restoreEnv();
      await teardownHandlerDatabase();
    });

    test("a write-class machine caller is refused by the guard on every migrated write route, with a deny row and nothing written", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";

      const before = await writeFootprint();

      // [handler, method, path, activity, action]
      const routes: ReadonlyArray<
        readonly [Parameters<typeof invoke>[0], string, string, string, string]
      > = [
        [postDefinition, "POST", definitions, "definition", "create"],
        [putDefinition, "PUT", `${definitions}/[id]`, "definition", "update"],
        [
          deleteDefinition,
          "DELETE",
          `${definitions}/[id]`,
          "definition",
          "delete"
        ],
        [
          postNewVersion,
          "POST",
          `${definitions}/[id]/new-version`,
          "definition",
          "create"
        ],
        [
          postPublish,
          "POST",
          `${definitions}/[id]/publish`,
          "definition",
          "publish"
        ],
        [
          postRetire,
          "POST",
          `${definitions}/[id]/retire`,
          "definition",
          "retire"
        ],
        [postDelegation, "POST", delegations, "delegation", "create"],
        [
          postRevoke,
          "POST",
          `${delegations}/[id]/revoke`,
          "delegation",
          "revoke"
        ],
        [postCancel, "POST", `${instances}/[id]/cancel`, "recovery", "cancel"],
        [postReassign, "POST", `${tasks}/[id]/reassign`, "recovery", "reassign"]
      ];

      for (const [handler, method, path, activity, action] of routes) {
        const refused = await call(
          handler,
          method,
          path,
          writerToken,
          {},
          `w6-machine-${crypto.randomUUID()}`,
          path.includes("[id]") ? ID : undefined
        );

        expect(`${method} ${path}: ${refused.status}`).toBe(
          `${method} ${path}: 403`
        );
        expect(refused.body.error?.code).toBe("ACCESS_DENIED");

        const rows = (await admin()`
        SELECT decision, matched_policy
        FROM awcms_abac_decision_logs
        WHERE tenant_id = ${tenantId}
          AND machine_credential_id = ${writerCredentialId}
          AND module_key = 'workflow'
          AND activity_code = ${activity}
          AND action = ${action}
      `) as { decision: string; matched_policy: string }[];

        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.decision === "deny")).toBe(true);
        expect(rows.every((row) => row.matched_policy === SENTINEL)).toBe(true);
      }

      expect(await writeFootprint()).toBe(before);
    });

    test("a read-only machine caller still reaches the validate dry run", async () => {
      if (!ready) return;

      const reader = await seedCredential(
        "wave6 reader",
        ["workflow.definition.read"],
        [],
        ["127.0.0.0/8", "::1/128"]
      );
      const answer = await call(
        postValidate,
        "POST",
        `${definitions}/[id]/validate`,
        reader.token,
        {},
        undefined,
        ID
      );

      expect(answer.status).toBe(404);
    });

    test("a caller without permission is refused 403 before a header, body or query refusal", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";

      const before = await writeFootprint();

      for (const [handler, method, path] of [
        [postDefinition, "POST", definitions],
        [deleteDefinition, "DELETE", `${definitions}/[id]`],
        [postDelegation, "POST", delegations],
        [postCancel, "POST", `${instances}/[id]/cancel`],
        [postReassign, "POST", `${tasks}/[id]/reassign`],
        [listDefinitions, "GET", `${definitions}?lifecycleStatus=nonsense`],
        [listTasks, "GET", `${tasks}?status=nonsense`],
        [listDelegations, "GET", delegations]
      ] as const) {
        const denied = await call(
          handler,
          method,
          path,
          noRoleToken,
          method === "GET" ? undefined : {},
          undefined,
          path.includes("[id]") ? ID : undefined
        );

        expect(`${method} ${path}: ${denied.status}`).toBe(
          `${method} ${path}: 403`
        );
      }

      expect(await writeFootprint()).toBe(before);
    });

    test("enforce: factory and helper routes are charged, a denied request never charges, and a read is not charged", async () => {
      if (!ready) return;

      for (const [handler, path, budget] of [
        [postCancel, `${instances}/[id]/cancel`, "ROUTE_WRITE_RATE_LIMIT_MAX"],
        [postDecision, `${tasks}/[id]/decisions`, "ROUTE_WRITE_RATE_LIMIT_MAX"],
        [
          postForce,
          `${tasks}/[id]/force-decision`,
          "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX"
        ],
        [
          postReassign,
          `${tasks}/[id]/reassign`,
          "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX"
        ]
      ] as const) {
        restoreEnv();
        resetRateLimitForTests();
        process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
        process.env[budget] = "2";

        // No Idempotency-Key: an allowed request stops at 400, after the charge.
        const run = (token: string) =>
          call(handler, "POST", path, token, {}, undefined, ID);

        for (let i = 0; i < 4; i += 1) {
          expect((await run(noRoleToken)).status).toBe(403);
        }

        expect((await run(ownerToken)).status).toBe(400);
        expect((await run(ownerToken)).status).toBe(400);

        const refused = await run(ownerToken);

        expect(`${path}: ${refused.status}`).toBe(`${path}: 429`);
        expect(refused.body.error?.code).toBe("RATE_LIMITED");
        expect(
          Number(refused.response.headers.get("retry-after"))
        ).toBeGreaterThan(0);
        expect(
          (await call(listDefinitions, "GET", definitions, ownerToken)).status
        ).toBe(200);
      }
    });

    test("report: nothing is refused, however far over budget", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";

      for (let i = 0; i < 3; i += 1) {
        const answer = await call(
          postDecision,
          "POST",
          `${tasks}/[id]/decisions`,
          ownerToken,
          {},
          undefined,
          ID
        );

        expect(answer.status).toBe(400);
      }
    });

    test("an allowed caller manages definitions and delegations through the factory, with the same replay and audit rows", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";

      const audits = () =>
        count(
          `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}'`
        );
      // One permitted request: 200, and exactly `added` new audit rows.
      const write = async (added: number, ...args: Parameters<typeof call>) => {
        const before = await audits();
        const answer = await call(...args);

        expect(`${args[1]} ${args[2]}: ${answer.status}`).toBe(
          `${args[1]} ${args[2]}: 200`
        );
        expect(await audits()).toBe(before + added);

        return answer.body.data!;
      };
      const created = await write(
        0,
        postDefinition,
        "POST",
        definitions,
        ownerToken,
        { workflowKey: "w6-flow", name: "Wave six", graph: graph() }
      );
      const definitionId = (created.definition as { id: string }).id;
      const onDefinition = (
        handler: Parameters<typeof invoke>[0],
        method: string,
        suffix: string,
        id: string,
        added: number,
        body?: unknown,
        key?: string
      ) =>
        write(
          added,
          handler,
          method,
          `${definitions}/[id]${suffix}`,
          ownerToken,
          body,
          key,
          id
        );

      await onDefinition(putDefinition, "PUT", "", definitionId, 0, {
        name: "Wave six, renamed"
      });
      await onDefinition(
        postValidate,
        "POST",
        "/validate",
        definitionId,
        0,
        {}
      );

      const publishKey = `w6-publish-${crypto.randomUUID()}`;
      const published = await onDefinition(
        postPublish,
        "POST",
        "/publish",
        definitionId,
        1,
        undefined,
        publishKey
      );
      const replayed = await onDefinition(
        postPublish,
        "POST",
        "/publish",
        definitionId,
        0,
        undefined,
        publishKey
      );

      expect(replayed).toEqual(published);

      const draft = await onDefinition(
        postNewVersion,
        "POST",
        "/new-version",
        definitionId,
        0
      );

      await onDefinition(
        deleteDefinition,
        "DELETE",
        "",
        String(draft.id),
        1,
        { reason: "not needed" },
        `w6-delete-${crypto.randomUUID()}`
      );
      await onDefinition(
        postRetire,
        "POST",
        "/retire",
        definitionId,
        1,
        undefined,
        `w6-retire-${crypto.randomUUID()}`
      );

      const delegationBody = {
        delegateTenantUserId: noRoleUserId,
        reason: "leave"
      };
      const delegationKey = `w6-delegate-${crypto.randomUUID()}`;
      const delegated = await write(
        1,
        postDelegation,
        "POST",
        delegations,
        ownerToken,
        delegationBody,
        delegationKey
      );

      expect(
        await write(
          0,
          postDelegation,
          "POST",
          delegations,
          ownerToken,
          delegationBody,
          delegationKey
        )
      ).toEqual(delegated);

      await write(
        1,
        postRevoke,
        "POST",
        `${delegations}/[id]/revoke`,
        ownerToken,
        { reason: "back" },
        `w6-revoke-${crypto.randomUUID()}`,
        (delegated.delegation as { id: string }).id
      );
    });
  }
);
