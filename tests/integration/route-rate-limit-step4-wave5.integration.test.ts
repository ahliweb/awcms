/**
 * ADR-0193 migration step 4, wave 5 (the comment moderation, office and profile
 * routes), driven through the REAL route handlers against a real PostgreSQL
 * (WORLD-2 of the harness).
 *
 * What this pins:
 *
 * - Machine callers (ADR-0092, issue #2184). The hand-rolled openings passed no
 *   client address; the route factory does. Every migrated write route declares
 *   `machineWrite: "refuse"`, so a write-class one inside its CIDR is refused
 *   by the access guard (403 ACCESS_DENIED, a DENY row with the ADR-0092
 *   sentinel, nothing written).
 * - The order of answers: a refused body or query now comes after the
 *   permission answer, except on the two moderation routes whose guard is read
 *   off the body, which keep answering their input refusals first.
 * - The limiter: a migrated route is charged the default `write` budget in
 *   enforce mode, a request the guard denies never charges, a read is never
 *   charged, and report mode refuses nothing.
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
import { POST as postArchive } from "../../src/pages/api/v1/comments/admin/[id]/archive";
import { POST as postModerate } from "../../src/pages/api/v1/comments/admin/[id]/moderate";
import { POST as postRestoreComment } from "../../src/pages/api/v1/comments/admin/[id]/restore";
import { POST as postBulk } from "../../src/pages/api/v1/comments/admin/bulk-moderate";
import { PUT as putSettings } from "../../src/pages/api/v1/comments/admin/settings";
import {
  DELETE as deleteOffice,
  PATCH as patchOffice
} from "../../src/pages/api/v1/offices/[id]";
import { POST as postRestoreOffice } from "../../src/pages/api/v1/offices/[id]/restore";
import {
  GET as listOffices,
  POST as postOffice
} from "../../src/pages/api/v1/offices/index";
import {
  DELETE as deleteProfile,
  PATCH as patchProfile
} from "../../src/pages/api/v1/profiles/[id]";
import { POST as postIdentifier } from "../../src/pages/api/v1/profiles/[id]/identifiers";
import {
  GET as listProfiles,
  POST as postProfile
} from "../../src/pages/api/v1/profiles/index";
// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const SENTINEL = "machine_credential_write_forbidden";
const ID = "00000000-0000-4000-8000-0000000000ee";

let tenantId = "";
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
  "ROUTE_WRITE_RATE_LIMIT_MAX"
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
  const parts = [];

  for (const table of [
    "awcms_audit_events",
    "awcms_offices",
    "awcms_profiles",
    "awcms_profile_identifiers",
    "awcms_comments_settings",
    "awcms_comments_moderation_events",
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
  "comments.moderation.approve",
  "comments.moderation.reject",
  "comments.moderation.archive",
  "comments.moderation.restore",
  "comments.settings.update",
  "tenant_admin.office_management.create",
  "tenant_admin.office_management.update",
  "tenant_admin.office_management.delete",
  "profile_identity.profile_management.create",
  "profile_identity.profile_management.update",
  "profile_identity.profile_management.delete"
];

const comments = "/api/v1/comments/admin";
const offices = "/api/v1/offices";
const profiles = "/api/v1/profiles";

const moderationBody = { decision: "approve", commentIds: [ID] };

suite(
  "the comment, office and profile routes on the route factory (ADR-0193 step 4, wave 5)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "w5-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "W5 Co",
            tenantCode: "w5-co",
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
      VALUES (${tenantId}, ${profile[0]!.id}, 'w5-norole@example.com', 'x') RETURNING id
    `) as { id: string }[];

      await sql`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenantId}, ${identity[0]!.id})
    `;

      noRoleToken = generateSessionToken();

      await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
    `;

      const writer = await seedCredential(
        "wave5 writer",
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
      resetRateLimitForTests();

      const before = await writeFootprint();

      // [handler, method, path, body, module, activity, action]
      const routes: ReadonlyArray<
        readonly [
          Parameters<typeof invoke>[0],
          string,
          string,
          unknown,
          string,
          string,
          string
        ]
      > = [
        [
          postArchive,
          "POST",
          `${comments}/[id]/archive`,
          {},
          "comments",
          "moderation",
          "archive"
        ],
        [
          postModerate,
          "POST",
          `${comments}/[id]/moderate`,
          moderationBody,
          "comments",
          "moderation",
          "approve"
        ],
        [
          postRestoreComment,
          "POST",
          `${comments}/[id]/restore`,
          {},
          "comments",
          "moderation",
          "restore"
        ],
        [
          postBulk,
          "POST",
          `${comments}/bulk-moderate`,
          moderationBody,
          "comments",
          "moderation",
          "approve"
        ],
        [
          putSettings,
          "PUT",
          `${comments}/settings`,
          {},
          "comments",
          "settings",
          "update"
        ],
        [
          postOffice,
          "POST",
          offices,
          {},
          "tenant_admin",
          "office_management",
          "create"
        ],
        [
          patchOffice,
          "PATCH",
          `${offices}/[id]`,
          {},
          "tenant_admin",
          "office_management",
          "update"
        ],
        [
          deleteOffice,
          "DELETE",
          `${offices}/[id]`,
          undefined,
          "tenant_admin",
          "office_management",
          "delete"
        ],
        [
          postRestoreOffice,
          "POST",
          `${offices}/[id]/restore`,
          undefined,
          "tenant_admin",
          "office_management",
          "update"
        ],
        [
          postProfile,
          "POST",
          profiles,
          {},
          "profile_identity",
          "profile_management",
          "create"
        ],
        [
          patchProfile,
          "PATCH",
          `${profiles}/[id]`,
          {},
          "profile_identity",
          "profile_management",
          "update"
        ],
        [
          deleteProfile,
          "DELETE",
          `${profiles}/[id]`,
          {},
          "profile_identity",
          "profile_management",
          "delete"
        ],
        [
          postIdentifier,
          "POST",
          `${profiles}/[id]/identifiers`,
          {},
          "profile_identity",
          "profile_management",
          "create"
        ]
      ];

      for (const [
        handler,
        method,
        path,
        body,
        moduleKey,
        activity,
        action
      ] of routes) {
        const refused = await call(
          handler,
          method,
          path,
          writerToken,
          body,
          `w5-machine-${crypto.randomUUID()}`,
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
          AND module_key = ${moduleKey}
          AND activity_code = ${activity}
          AND action = ${action}
      `) as { decision: string; matched_policy: string }[];

        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.decision === "deny")).toBe(true);
        expect(rows.every((row) => row.matched_policy === SENTINEL)).toBe(true);
      }

      // A moderation body that is refused has no action to read, so the machine
      // caller is decided on the declared unprepared guard: 403, not 400.
      for (const [handler, path] of [
        [postModerate, `${comments}/[id]/moderate`],
        [postBulk, `${comments}/bulk-moderate`]
      ] as const) {
        const unprepared = await call(
          handler,
          "POST",
          path,
          writerToken,
          { decision: "nonsense" },
          `w5-machine-${crypto.randomUUID()}`,
          path.includes("[id]") ? ID : undefined
        );

        expect(unprepared.status).toBe(403);
        expect(unprepared.body.error?.code).toBe("ACCESS_DENIED");
      }

      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_abac_decision_logs WHERE tenant_id = '${tenantId}' AND machine_credential_id = '${writerCredentialId}' AND decision = 'allow'`
        )
      ).toBe(0);
      expect(await writeFootprint()).toBe(before);
    });

    test("a caller without permission is refused 403 before a header, body or query refusal; the moderation routes keep answering their input first", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const before = await writeFootprint();

      // No Idempotency-Key and no usable input: an authorized caller would hear
      // 400 about those, an unauthorized one must hear 403.
      for (const [handler, method, path, body] of [
        [putSettings, "PUT", `${comments}/settings`, {}],
        [postArchive, "POST", `${comments}/[id]/archive`, {}],
        [postOffice, "POST", offices, {}],
        [deleteOffice, "DELETE", `${offices}/[id]`, { reason: " " }],
        [listOffices, "GET", `${offices}?cursor=nonsense`, undefined],
        [postProfile, "POST", profiles, {}],
        [listProfiles, "GET", `${profiles}?limit=0`, undefined]
      ] as const) {
        const denied = await call(
          handler,
          method,
          path,
          noRoleToken,
          body,
          undefined,
          path.includes("[id]") ? ID : undefined
        );

        expect(`${path}: ${denied.status}`).toBe(`${path}: 403`);
      }

      for (const [handler, path] of [
        [postModerate, `${comments}/[id]/moderate`],
        [postBulk, `${comments}/bulk-moderate`]
      ] as const) {
        const id = path.includes("[id]") ? ID : undefined;
        const noHeader = await call(
          handler,
          "POST",
          path,
          noRoleToken,
          moderationBody,
          undefined,
          id
        );

        expect(noHeader.status).toBe(400);
        expect(noHeader.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");

        const denied = await call(
          handler,
          "POST",
          path,
          noRoleToken,
          moderationBody,
          `w5-moderation-${crypto.randomUUID()}`,
          id
        );

        expect(denied.status).toBe(403);
      }

      expect(await writeFootprint()).toBe(before);
    });

    test("write: a migrated route has the default write budget, a denied request never charges, and a read is not charged", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      const run = (token: string) =>
        call(
          postRestoreOffice,
          "POST",
          `${offices}/[id]/restore`,
          token,
          undefined,
          undefined,
          ID
        );

      for (let i = 0; i < 4; i += 1) {
        expect((await run(noRoleToken)).status).toBe(403);
      }

      expect((await run(ownerToken)).status).toBe(404);
      expect((await run(ownerToken)).status).toBe(404);

      const refused = await run(ownerToken);

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);

      expect((await call(listOffices, "GET", offices, ownerToken)).status).toBe(
        200
      );
    });

    test("report: nothing is refused, however far over budget", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      for (let i = 0; i < 3; i += 1) {
        expect(
          (
            await call(
              postRestoreOffice,
              "POST",
              `${offices}/[id]/restore`,
              ownerToken,
              undefined,
              undefined,
              ID
            )
          ).status
        ).toBe(404);
      }
    });

    test("an allowed caller creates, edits, deletes and restores through the factory, each with one audit row", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      const audits = () =>
        count(
          `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}'`
        );
      // One permitted write: its answer, and exactly one new audit row.
      const write = async (...args: Parameters<typeof call>) => {
        const before = await audits();
        const answer = await call(...args);

        // Creating an office is the one that answers 201.
        expect(answer.status).toBe(args[0] === postOffice ? 201 : 200);
        expect(await audits()).toBe(before + 1);

        return answer.body.data!;
      };
      const office = { officeCode: "w5-b1", officeName: "Branch one" };
      const officeId = String(
        (await write(postOffice, "POST", offices, ownerToken, office)).id
      );
      const twice = await call(postOffice, "POST", offices, ownerToken, office);

      expect(twice.status).toBe(409);

      const renamed = await write(
        patchOffice,
        "PATCH",
        `${offices}/[id]`,
        ownerToken,
        { officeName: "Branch two" },
        undefined,
        officeId
      );

      expect(renamed.officeName).toBe("Branch two");
      await write(
        deleteOffice,
        "DELETE",
        `${offices}/[id]`,
        ownerToken,
        { reason: "closed" },
        undefined,
        officeId
      );
      await write(
        postRestoreOffice,
        "POST",
        `${offices}/[id]/restore`,
        ownerToken,
        undefined,
        undefined,
        officeId
      );

      // The columns the projection leaves out must not come back.
      const hidden = ["tenantId", "createdBy", "updatedBy", "deletedBy"];
      const expectProjected = (record: object) => {
        for (const name of hidden) expect(record).not.toHaveProperty(name);
      };
      const created = await write(postProfile, "POST", profiles, ownerToken, {
        profileType: "person",
        displayName: "Wave Five"
      });
      const profileId = String(created.id);
      const edited = await write(
        patchProfile,
        "PATCH",
        `${profiles}/[id]`,
        ownerToken,
        { displayName: "Wave Six" },
        undefined,
        profileId
      );
      const listed = (await call(listProfiles, "GET", profiles, ownerToken))
        .body.data!.items as { id: string; displayName: string }[];
      const row = listed.find((item) => item.id === profileId)!;

      expect(row.displayName).toBe("Wave Six");
      expectProjected(created);
      expectProjected(edited);
      expectProjected(row);
      await write(
        deleteProfile,
        "DELETE",
        `${profiles}/[id]`,
        ownerToken,
        { reason: "duplicate" },
        undefined,
        profileId
      );
    });
  }
);
