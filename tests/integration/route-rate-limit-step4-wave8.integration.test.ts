/**
 * ADR-0193 migration step 4, wave 8 (tenant domains, module sync, media, form
 * drafts and the domain event operator routes), driven through the REAL route
 * handlers against a real PostgreSQL (WORLD-2 of the harness).
 *
 * What this pins:
 *
 * - Machine callers (ADR-0092, issue #2184): every write refuses them, with a
 *   deny row and nothing written.
 * - The order of answers: a body or query that is invalid (proven by the 400 an
 *   allowed caller gets for the same request) is refused 403 for a caller
 *   without permission.
 * - The limiter: writes are charged in enforce mode on factory and helper
 *   routes, a denied request and a read never charge, and report mode refuses
 *   nothing.
 * - An allowed caller gets the same success shapes, replays and audit rows.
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
import { POST as replayDelivery } from "../../src/pages/api/v1/domain-events/deliveries/[id]/replay";
import { POST as pauseConsumer } from "../../src/pages/api/v1/domain-events/consumers/[name]/pause";
import { POST as resumeConsumer } from "../../src/pages/api/v1/domain-events/consumers/[name]/resume";
import {
  DELETE as deleteDraft,
  PATCH as patchDraft
} from "../../src/pages/api/v1/form-drafts/[id]";
import { POST as submitDraft } from "../../src/pages/api/v1/form-drafts/[id]/submit";
import {
  GET as listDrafts,
  POST as postDraft
} from "../../src/pages/api/v1/form-drafts/index";
import {
  GET as getEnforcement,
  POST as enableEnforcement
} from "../../src/pages/api/v1/media/enforcement";
import { POST as cancelUpload } from "../../src/pages/api/v1/media/news-images/upload-sessions/[id]/cancel";
import { POST as createUpload } from "../../src/pages/api/v1/media/news-images/upload-sessions/index";
import { POST as syncModules } from "../../src/pages/api/v1/modules/sync";
import {
  DELETE as deleteDomain,
  PATCH as patchDomain
} from "../../src/pages/api/v1/tenant/domains/[id]";
import { POST as setPrimaryDomain } from "../../src/pages/api/v1/tenant/domains/[id]/set-primary";
import { POST as verifyDomain } from "../../src/pages/api/v1/tenant/domains/[id]/verify";
import {
  GET as listDomains,
  POST as postDomain
} from "../../src/pages/api/v1/tenant/domains/index";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const SENTINEL = "machine_credential_write_forbidden";
const ID = "00000000-0000-4000-8000-0000000000f8";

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
  // The one path parameter of the route: `[id]`, or `[name]` of a consumer.
  const param = path.includes("[name]") ? "name" : "id";

  return invoke<Failure & { data?: Record<string, unknown> }>(handler, {
    method,
    path: path.replace(`[${param}]`, id ?? ""),
    ...(id ? { params: { [param]: id } } : {}),
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      ...(key ? { "idempotency-key": key } : {})
    },
    body,
    routePattern: path.split("?")[0],
    locals: { correlationId: crypto.randomUUID() }
  });
}

const ENV_NAMES = [
  "ROUTE_RATE_LIMIT_MODE",
  "ROUTE_WRITE_RATE_LIMIT_MAX",
  "NEWS_MEDIA_R2_ENABLED"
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

const domains = "/api/v1/tenant/domains";
const media = "/api/v1/media";
const drafts = "/api/v1/form-drafts";
const events = "/api/v1/domain-events";

/** One write of the wave: the handler, its permission, and an invalid request. */
type Write = {
  handler: Parameters<typeof invoke>[0];
  method: string;
  path: string;
  /** `module.activity.action`. */
  permission: string;
  body?: unknown;
  /**
   * What an ALLOWED caller is answered for `body` without an idempotency key:
   * the refusal a caller without permission must NOT see. `undefined` when the
   * route takes no input that can be refused.
   */
  refusal?: number;
};

const WRITES: readonly Write[] = [
  {
    handler: postDomain,
    method: "POST",
    path: domains,
    permission: "tenant_domain.domains.create",
    body: { hostname: 5 },
    refusal: 400
  },
  {
    handler: patchDomain,
    method: "PATCH",
    path: `${domains}/[id]`,
    permission: "tenant_domain.domains.update",
    body: { domainType: "nonsense" },
    refusal: 400
  },
  {
    handler: deleteDomain,
    method: "DELETE",
    path: `${domains}/[id]`,
    permission: "tenant_domain.domains.delete",
    body: { reason: 5 },
    refusal: 400
  },
  {
    handler: setPrimaryDomain,
    method: "POST",
    path: `${domains}/[id]/set-primary`,
    permission: "tenant_domain.domains.set_primary",
    refusal: 400
  },
  {
    handler: verifyDomain,
    method: "POST",
    path: `${domains}/[id]/verify`,
    permission: "tenant_domain.domains.verify",
    refusal: 400
  },
  {
    handler: syncModules,
    method: "POST",
    path: "/api/v1/modules/sync",
    permission: "module_management.modules.sync"
  },
  {
    handler: enableEnforcement,
    method: "POST",
    path: `${media}/enforcement`,
    permission: "media_library.enforcement.enable",
    refusal: 400
  },
  {
    // R2 is not configured in this suite: the held refusal is a 502.
    handler: createUpload,
    method: "POST",
    path: `${media}/news-images/upload-sessions`,
    permission: "media_library.media.create",
    body: { mimeType: 5 },
    refusal: 502
  },
  {
    handler: cancelUpload,
    method: "POST",
    path: `${media}/news-images/upload-sessions/[id]/cancel`,
    permission: "media_library.media.cancel"
  },
  {
    handler: postDraft,
    method: "POST",
    path: drafts,
    permission: "form_drafts.draft.create",
    body: { moduleKey: 5 },
    refusal: 400
  },
  {
    handler: patchDraft,
    method: "PATCH",
    path: `${drafts}/[id]`,
    permission: "form_drafts.draft.update",
    body: { currentStep: 5 },
    refusal: 400
  },
  {
    handler: deleteDraft,
    method: "DELETE",
    path: `${drafts}/[id]`,
    permission: "form_drafts.draft.delete",
    body: { reason: 5 },
    refusal: 400
  },
  {
    handler: submitDraft,
    method: "POST",
    path: `${drafts}/[id]/submit`,
    permission: "form_drafts.draft.update",
    refusal: 400
  },
  {
    handler: pauseConsumer,
    method: "POST",
    path: `${events}/consumers/[name]/pause`,
    permission: "domain_event_runtime.consumers.manage",
    body: { reason: 5 },
    refusal: 400
  },
  {
    handler: resumeConsumer,
    method: "POST",
    path: `${events}/consumers/[name]/resume`,
    permission: "domain_event_runtime.consumers.manage"
  },
  {
    handler: replayDelivery,
    method: "POST",
    path: `${events}/deliveries/[id]/replay`,
    permission: "domain_event_runtime.deliveries.replay",
    body: { reason: 5 },
    refusal: 400
  }
];

const paramFor = (path: string) =>
  path.includes("[name]")
    ? "w8.unknown"
    : path.includes("[id]")
      ? ID
      : undefined;

const send = (write: Write, token: string, body: unknown) =>
  call(
    write.handler,
    write.method,
    write.path,
    token,
    body,
    undefined,
    paramFor(write.path)
  );

const label = (write: Write) => `${write.method} ${write.path}`;

suite("the wave 8 routes and the default rate limit", () => {
  beforeAll(async () => {
    delete process.env.NEWS_MEDIA_R2_ENABLED;
    ready = await ensureHandlerDatabaseReady();
    if (!ready) return;

    await resetHandlerDatabase();

    const loginIdentifier = "w8-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "W8 Co",
          tenantCode: "w8-co",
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
      VALUES (${tenantId}, ${profile[0]!.id}, 'w8-norole@example.com', 'x') RETURNING id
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
      "wave8 writer",
      [
        ...new Set(
          WRITES.map((write) => write.permission).filter((permission) =>
            /\.(create|update)$/.test(permission)
          )
        )
      ],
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

  test("a write-class machine caller is refused on every write, with a deny row and no audit row", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";

    const audits = () =>
      count(
        `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}'`
      );
    const before = await audits();

    for (const write of WRITES) {
      const refused = await send(write, writerToken, write.body ?? {});

      expect(`${label(write)}: ${refused.status}`).toBe(`${label(write)}: 403`);
      expect(refused.body.error?.code).toBe("ACCESS_DENIED");

      const [moduleKey, activity] = write.permission.split(".");
      const rows = (await admin()`
        SELECT decision, matched_policy
        FROM awcms_abac_decision_logs
        WHERE tenant_id = ${tenantId}
          AND machine_credential_id = ${writerCredentialId}
          AND module_key = ${moduleKey!}
          AND activity_code = ${activity!}
      `) as { decision: string; matched_policy: string }[];

      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.decision === "deny")).toBe(true);
      expect(rows.every((row) => row.matched_policy === SENTINEL)).toBe(true);
    }

    expect(await audits()).toBe(before);
  });

  test("an invalid request is a 400 for an allowed caller and a 403 for a caller without permission", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";

    for (const write of WRITES) {
      const denied = await send(write, noRoleToken, write.body);

      expect(`${label(write)}: ${denied.status}`).toBe(`${label(write)}: 403`);

      if (write.refusal !== undefined) {
        const allowed = await send(write, ownerToken, write.body);

        expect(`${label(write)}: ${allowed.status}`).toBe(
          `${label(write)}: ${write.refusal}`
        );
      }
    }

    for (const [handler, path] of [
      [listDomains, `${domains}?cursor=nonsense`],
      [listDrafts, `${drafts}?status=nonsense`]
    ] as const) {
      expect((await call(handler, "GET", path, noRoleToken)).status).toBe(403);
      expect((await call(handler, "GET", path, ownerToken)).status).toBe(400);
    }
  });

  test("enforce: factory and helper writes are charged, a denied request never charges, and a read is not charged", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
    process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";

    // [write, what the owner gets while inside the budget]
    for (const [handler, path, body, id, inside] of [
      [postDraft, drafts, {}, undefined, 400],
      [
        resumeConsumer,
        `${events}/consumers/[name]/resume`,
        {},
        "w8.unknown",
        404
      ],
      [verifyDomain, `${domains}/[id]/verify`, {}, ID, 400]
    ] as const) {
      resetRateLimitForTests();

      const run = (token: string) =>
        call(handler, "POST", path, token, body, undefined, id);

      for (let i = 0; i < 4; i += 1) {
        expect((await run(noRoleToken)).status).toBe(403);
      }

      expect((await run(ownerToken)).status).toBe(inside);
      expect((await run(ownerToken)).status).toBe(inside);

      const refused = await run(ownerToken);

      expect(`${path}: ${refused.status}`).toBe(`${path}: 429`);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);
      expect((await call(listDrafts, "GET", drafts, ownerToken)).status).toBe(
        200
      );
    }

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    expect((await call(postDraft, "POST", drafts, ownerToken, {})).status).toBe(
      400
    );
  });

  test("an allowed caller gets the same success answers, replays and audit rows", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";

    // One permitted request: 200, and exactly one new audit row.
    const write = async (
      action: string,
      handler: Parameters<typeof invoke>[0],
      method: string,
      path: string,
      body: unknown,
      id?: string,
      key?: string
    ) => {
      const audits = () =>
        count(
          `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}' AND action = '${action}'`
        );
      const before = await audits();
      const answer = await call(
        handler,
        method,
        path,
        ownerToken,
        body,
        key,
        id
      );

      expect(`${method} ${path}: ${answer.status}`).toBe(
        `${method} ${path}: 200`
      );
      expect(await audits()).toBe(before + 1);

      return answer.body.data!;
    };

    const draft = await write("create", postDraft, "POST", drafts, {
      moduleKey: "admin_examples",
      wizardKey: "wizard_fixture",
      resourceType: "example",
      currentStep: "one",
      payload: {}
    });
    const draftId = String(draft.id);
    const patched = await call(
      patchDraft,
      "PATCH",
      `${drafts}/[id]`,
      ownerToken,
      { currentStep: "two" },
      undefined,
      draftId
    );

    expect(patched.status).toBe(200);
    expect(patched.body.data?.currentStep).toBe("two");

    const submitted = await write(
      "submit",
      submitDraft,
      "POST",
      `${drafts}/[id]/submit`,
      undefined,
      draftId,
      "w8-submit"
    );
    const replayed = await call(
      submitDraft,
      "POST",
      `${drafts}/[id]/submit`,
      ownerToken,
      undefined,
      "w8-submit",
      draftId
    );

    expect(replayed.status).toBe(200);
    expect(replayed.body.data).toEqual(submitted);

    expect(
      await write(
        "delete",
        deleteDraft,
        "DELETE",
        `${drafts}/[id]`,
        { reason: "not needed" },
        draftId
      )
    ).toEqual({ id: draftId, deleted: true });

    const domain = await write(
      "tenant_domain.domain.created",
      postDomain,
      "POST",
      domains,
      { hostname: "w8.example.com" }
    );
    const domainId = String(domain.id);

    await write(
      "tenant_domain.domain.updated",
      patchDomain,
      "PATCH",
      `${domains}/[id]`,
      { domainType: "subdomain" },
      domainId
    );

    // Not verified yet, so it cannot become primary: the handler's own answer.
    const primary = await call(
      setPrimaryDomain,
      "POST",
      `${domains}/[id]/set-primary`,
      ownerToken,
      undefined,
      "w8-primary",
      domainId
    );

    expect(primary.status).toBe(409);
    expect(primary.body.error?.code).toBe("INVALID_STATUS_TRANSITION");

    expect(
      await write(
        "tenant_domain.domain.deleted",
        deleteDomain,
        "DELETE",
        `${domains}/[id]`,
        { reason: "not needed" },
        domainId
      )
    ).toEqual({ id: domainId, deleted: true });

    await write(
      "modules_synced",
      syncModules,
      "POST",
      "/api/v1/modules/sync",
      undefined
    );

    const enforcement = await call(
      getEnforcement,
      "GET",
      `${media}/enforcement`,
      ownerToken
    );

    expect(enforcement.status).toBe(200);
    expect(enforcement.body.data?.enforced).toBe(false);
    expect(enforcement.body.data?.ready).toBe(false);

    expect(
      (
        await call(
          cancelUpload,
          "POST",
          `${media}/news-images/upload-sessions/[id]/cancel`,
          ownerToken,
          undefined,
          undefined,
          ID
        )
      ).status
    ).toBe(404);
  });
});
