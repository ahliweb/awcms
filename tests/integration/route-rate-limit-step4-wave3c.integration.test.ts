/**
 * ADR-0193 migration step 4, wave 3c (the theming admin routes), driven through
 * the REAL route handlers against a real PostgreSQL (WORLD-2 of the harness).
 *
 * What this pins:
 *
 * - Machine credentials (ADR-0092, issue #2184). The hand-rolled openings
 *   passed no client address; the route factory does. Every migrated write
 *   route declares `machineWrite: "refuse"`, so a write-class credential inside
 *   its CIDR is refused by the access guard (403 ACCESS_DENIED, a DENY row with
 *   the ADR-0092 sentinel, nothing written).
 * - The unchanged behavior the move must not disturb: input and header
 *   refusals still come after the permission answer, the `Idempotency-Key`
 *   contract (required, replay, conflict) is unchanged.
 * - The limiter: a migrated route is charged the default `write` budget in
 *   enforce mode, a request the guard denies never charges, and report mode
 *   refuses nothing.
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
import { PUT as putDraft } from "../../src/pages/api/v1/theming/draft";
import { POST as postPreview } from "../../src/pages/api/v1/theming/preview";
import { POST as postPublish } from "../../src/pages/api/v1/theming/publish";
import { POST as postRetire } from "../../src/pages/api/v1/theming/retire";
import { POST as postRollback } from "../../src/pages/api/v1/theming/rollback";
import { POST as postValidate } from "../../src/pages/api/v1/theming/validate";
import { GET as getTheming } from "../../src/pages/api/v1/theming/index";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const SENTINEL = "machine_credential_write_forbidden";
const ID = "00000000-0000-4000-8000-0000000000dd";

const CONFIG = {
  themeKey: "aria",
  tokenOverrides: { color_primary: "#123456", font_body: "serif" },
  slotSelections: { header: "split" },
  sectionOrder: ["cta", "hero"],
  navPlacement: "side"
};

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
  key?: string
) {
  return invoke<Failure & { data?: Record<string, unknown> }>(handler, {
    method,
    path,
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
    "awcms_theming_config_versions",
    "awcms_theming_tenant_state",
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

/** Every route guard of the wave, so a refusal can only come from the machine gate. */
const GUARD_KEYS = [
  "theming.config.read",
  "theming.config.update",
  "theming.version.publish",
  "theming.version.archive",
  "theming.version.restore",
  "theming.preview.create"
];

suite(
  "the theming admin routes on the route factory (ADR-0193 step 4, wave 3c)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "w3c-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "W3c Co",
            tenantCode: "w3c-co",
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
      VALUES (${tenantId}, ${profile[0]!.id}, 'w3c-norole@example.com', 'x') RETURNING id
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
        "wave3c writer",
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

    test("a write-class machine credential is refused by the guard on every migrated write route, with a deny row and nothing written", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const before = await writeFootprint();

      // [handler, method, path, body, activity, action]
      const routes: ReadonlyArray<
        readonly [
          Parameters<typeof invoke>[0],
          string,
          string,
          unknown,
          string,
          string
        ]
      > = [
        [putDraft, "PUT", "/api/v1/theming/draft", CONFIG, "config", "update"],
        [
          postPublish,
          "POST",
          "/api/v1/theming/publish",
          {},
          "version",
          "publish"
        ],
        [
          postRetire,
          "POST",
          "/api/v1/theming/retire",
          {},
          "version",
          "archive"
        ],
        [
          postRollback,
          "POST",
          "/api/v1/theming/rollback",
          { versionId: ID },
          "version",
          "restore"
        ],
        [
          postPreview,
          "POST",
          "/api/v1/theming/preview",
          {},
          "preview",
          "create"
        ]
      ];

      for (const [handler, method, path, body, activity, action] of routes) {
        const refused = await call(
          handler,
          method,
          path,
          writerToken,
          body,
          `w3c-machine-${Math.random().toString(36).slice(2)}`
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
          AND module_key = 'theming'
          AND activity_code = ${activity}
          AND action = ${action}
      `) as { decision: string; matched_policy: string }[];

        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.decision === "deny")).toBe(true);
        expect(rows.every((row) => row.matched_policy === SENTINEL)).toBe(true);
      }

      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_abac_decision_logs WHERE tenant_id = '${tenantId}' AND machine_credential_id = '${writerCredentialId}' AND decision = 'allow'`
        )
      ).toBe(0);
      expect(await writeFootprint()).toBe(before);
    });

    test("a caller without permission is refused 403 before any header or body refusal, and writes nothing", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const before = await writeFootprint();

      // No Idempotency-Key and no usable body: an authorized caller would hear
      // 400 about those, an unauthorized one must hear 403.
      for (const [handler, method, path] of [
        [putDraft, "PUT", "/api/v1/theming/draft"],
        [postPublish, "POST", "/api/v1/theming/publish"],
        [postRetire, "POST", "/api/v1/theming/retire"],
        [postRollback, "POST", "/api/v1/theming/rollback"]
      ] as const) {
        const denied = await call(handler, method, path, noRoleToken, {});

        expect(`${path}: ${denied.status}`).toBe(`${path}: 403`);
      }

      expect(await writeFootprint()).toBe(before);
    });

    test("the Idempotency-Key contract is unchanged: required, replayed, and conflicting on a different body", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const noKey = await call(
        putDraft,
        "PUT",
        "/api/v1/theming/draft",
        ownerToken,
        CONFIG
      );

      expect(noKey.status).toBe(400);
      expect(noKey.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");

      const first = await call(
        putDraft,
        "PUT",
        "/api/v1/theming/draft",
        ownerToken,
        CONFIG,
        "w3c-draft-1"
      );

      expect(first.status).toBe(200);

      const replay = await call(
        putDraft,
        "PUT",
        "/api/v1/theming/draft",
        ownerToken,
        CONFIG,
        "w3c-draft-1"
      );

      expect(replay.status).toBe(200);
      expect(replay.body.data?.versionId).toBe(first.body.data?.versionId);

      const conflict = await call(
        putDraft,
        "PUT",
        "/api/v1/theming/draft",
        ownerToken,
        {
          ...CONFIG,
          tokenOverrides: { color_primary: "#abcdef", font_body: "serif" }
        },
        "w3c-draft-1"
      );

      expect(conflict.status).toBe(409);
      expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");

      const published = await call(
        postPublish,
        "POST",
        "/api/v1/theming/publish",
        ownerToken,
        {},
        "w3c-publish-1"
      );

      expect(published.status).toBe(200);
      expect(published.body.data?.versionNumber).toBe(1);

      const publishReplay = await call(
        postPublish,
        "POST",
        "/api/v1/theming/publish",
        ownerToken,
        {},
        "w3c-publish-1"
      );

      expect(publishReplay.status).toBe(200);
      expect(publishReplay.body.data?.versionId).toBe(
        published.body.data?.versionId
      );

      const overview = await call(
        getTheming,
        "GET",
        "/api/v1/theming",
        ownerToken
      );

      expect(overview.status).toBe(200);
      expect(
        (overview.body.data?.versions as unknown[] | undefined)?.length
      ).toBe(1);
    });

    test("write: a migrated route has the default write budget, and a denied request never charges", async () => {
      if (!ready) return;

      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      const run = (token: string) =>
        call(postValidate, "POST", "/api/v1/theming/validate", token, {
          themeKey: "aria"
        });

      for (let i = 0; i < 4; i += 1) {
        expect((await run(noRoleToken)).status).toBe(403);
      }

      expect((await run(ownerToken)).status).toBe(200);
      expect((await run(ownerToken)).status).toBe(200);

      const refused = await run(ownerToken);

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);

      // A read is never charged.
      expect(
        (await call(getTheming, "GET", "/api/v1/theming", ownerToken)).status
      ).toBe(200);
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
              postValidate,
              "POST",
              "/api/v1/theming/validate",
              ownerToken,
              { themeKey: "aria" }
            )
          ).status
        ).toBe(200);
      }
    });
  }
);
