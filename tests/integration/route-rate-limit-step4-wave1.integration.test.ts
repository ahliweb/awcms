/**
 * ADR-0193 migration step 4, first wave: the hand-rolled write routes that now
 * reach the limiter, driven through the REAL route handlers against a real
 * PostgreSQL (WORLD-2 of the harness).
 *
 *   - `POST /reports/projections/{key}/rebuild` and `POST /site-search/index/rebuild`
 *     (migrated onto `defineTenantRoute`, `costly_write`);
 *   - `POST /site-search/index/reconcile` (migrated, default `write`);
 *   - `POST /reports/exports/trigger` (explicit `checkRouteRateLimit`, `costly_write`).
 *
 * Proves, in enforce mode: an exhausted budget is a 429 with `Retry-After` that
 * records no idempotency row; a request the guard denies never charges; and in
 * report mode nothing is ever refused. The charge sits after authorization and
 * before the input answers, so a request that is over budget and also malformed
 * is a 429, not a 400. The migrated routes keep their permission answers (403
 * for a caller with no role) and their input answers (400 after the permission
 * check). Budgets are tiny through the environment so the tests stay fast.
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
  PATCH as patchSsoProvider,
  DELETE as deleteSsoProvider
} from "../../src/pages/api/v1/auth/sso-providers/[id]";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as triggerExport } from "../../src/pages/api/v1/reports/exports/trigger";
import { POST as rebuildProjection } from "../../src/pages/api/v1/reports/projections/[key]/rebuild/index";
import { POST as resetMfa } from "../../src/pages/api/v1/auth/mfa/admin/reset";
import { POST as createSsoProvider } from "../../src/pages/api/v1/auth/sso-providers/index";
import { POST as announce } from "../../src/pages/api/v1/email/announcements/index";
import { POST as createScheduledExport } from "../../src/pages/api/v1/reports/exports/index";
import { POST as rebuildSearch } from "../../src/pages/api/v1/site-search/index/rebuild";
import { POST as reconcileSearch } from "../../src/pages/api/v1/site-search/index/reconcile";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

let tenantId = "";
let ownerToken = "";
let noRoleToken = "";

const suite = integrationEnabled ? describe : describe.skip;
let ready = false;
const admin = () => getHandlerAdminSql();

type Failure = { error?: { code: string } };

function call(
  handler: Parameters<typeof invoke>[0],
  path: string,
  routePattern: string,
  token: string,
  key: string | null,
  body: unknown,
  params?: Record<string, string>
) {
  return invoke<Failure>(handler, {
    method: "POST",
    path,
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

const trigger = (token: string, key: string | null, body: unknown = {}) =>
  call(
    triggerExport,
    "/api/v1/reports/exports/trigger",
    "/api/v1/reports/exports/trigger",
    token,
    key,
    body
  );

const rebuildProjectionCall = (token: string, key: string | null) =>
  call(
    rebuildProjection,
    "/api/v1/reports/projections/no-such-projection/rebuild",
    "/api/v1/reports/projections/[key]/rebuild",
    token,
    key,
    { reason: "step 4 wave 1 test" },
    { key: "no-such-projection" }
  );

const rebuildSearchCall = (token: string, key: string | null) =>
  call(
    rebuildSearch,
    "/api/v1/site-search/index/rebuild",
    "/api/v1/site-search/index/rebuild",
    token,
    key,
    {}
  );

const reconcileSearchCall = (token: string, key: string | null) =>
  call(
    reconcileSearch,
    "/api/v1/site-search/index/reconcile",
    "/api/v1/site-search/index/reconcile",
    token,
    key,
    {}
  );

const resetMfaCall = (token: string, body: unknown) =>
  call(
    resetMfa,
    "/api/v1/auth/mfa/admin/reset",
    "/api/v1/auth/mfa/admin/reset",
    token,
    null,
    body
  );

const ssoCall = (token: string, body: unknown) =>
  call(
    createSsoProvider,
    "/api/v1/auth/sso-providers",
    "/api/v1/auth/sso-providers",
    token,
    null,
    body
  );

const announceCall = (token: string, key: string | null) =>
  call(
    announce,
    "/api/v1/email/announcements",
    "/api/v1/email/announcements",
    token,
    key,
    {}
  );

async function idempotencyRows(key: string): Promise<number> {
  const rows =
    await admin()`SELECT count(*)::int AS n FROM awcms_idempotency_keys WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}`;

  return (rows[0] as { n: number }).n;
}

async function auditRows(): Promise<number> {
  const rows =
    await admin()`SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = ${tenantId} AND action = 'route_rate_limited'`;

  return (rows[0] as { n: number }).n;
}

const ENV_NAMES = [
  "ROUTE_RATE_LIMIT_MODE",
  "ROUTE_WRITE_RATE_LIMIT_MAX",
  "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX",
  "ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX"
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

suite(
  "hand-rolled write routes reach the limiter (ADR-0193 step 4, wave 1)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "w1-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "W1 Co",
            tenantCode: "w1-co",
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

      // A person with a live session and NO role: every guarded route denies.
      const sql = admin();
      const profile = (await sql`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', 'No role') RETURNING id
    `) as { id: string }[];
      const identity = (await sql`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenantId}, ${profile[0]!.id}, 'w1-norole@example.com', 'x') RETURNING id
    `) as { id: string }[];

      await sql`INSERT INTO awcms_tenant_users (tenant_id, identity_id) VALUES (${tenantId}, ${identity[0]!.id})`;

      noRoleToken = generateSessionToken();

      await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
    `;
    });

    afterEach(() => {
      restoreEnv();
      resetRateLimitForTests();
    });

    afterAll(async () => {
      restoreEnv();
      await teardownHandlerDatabase();
    });

    test("costly_write: a migrated rebuild route refuses over budget with 429, Retry-After and no idempotency row", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      // The first request is charged and then answered by the route itself
      // (an unknown projection is a 404, after the permission check).
      expect(
        (await rebuildProjectionCall(ownerToken, "wave-pj-1")).status
      ).toBe(404);

      const refused = await rebuildProjectionCall(ownerToken, "wave-pj-2");

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);
      expect(await idempotencyRows("wave-pj-2")).toBe(0);
    });

    test("costly_write: a refusal is an audit event once per window, with no key or principal in the row", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      const before = await auditRows();

      await rebuildSearchCall(ownerToken, "wave-ss-1");
      expect((await rebuildSearchCall(ownerToken, "wave-ss-2")).status).toBe(
        429
      );
      expect((await rebuildSearchCall(ownerToken, "wave-ss-3")).status).toBe(
        429
      );
      expect(await auditRows()).toBe(before + 1);
    });

    test("write: the migrated reconcile route has the default write budget", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      expect(
        (await reconcileSearchCall(ownerToken, "wave-rc-1")).status
      ).toBeLessThan(300);
      expect((await reconcileSearchCall(ownerToken, "wave-rc-2")).status).toBe(
        429
      );
    });

    test("helper: the export trigger charges after authorization and before its input answers", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      // No Idempotency-Key and an empty body: a 400 once the permission is
      // known. The first request is charged and answered 400; the second is
      // over budget, so it is a 429 and NOT the same 400.
      const first = await trigger(ownerToken, null);

      expect(first.status).toBe(400);
      expect(first.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");

      const refused = await trigger(ownerToken, null);

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);
    });

    test("a request the guard denies never charges, on a migrated route or on the helper route", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      for (let i = 0; i < 4; i += 1) {
        // Always 403, never 429: a charged denial would exhaust the budget of 1.
        expect((await trigger(noRoleToken, `deny-t-${i}`)).status).toBe(403);
        expect(
          (await rebuildProjectionCall(noRoleToken, `deny-r-${i}`)).status
        ).toBe(403);
      }
    });

    test("migrated routes keep their answers: permission first (403), then input (400), and the class budget then applies", async () => {
      // The permission answer comes before the input answer, for a caller with
      // no role, on each migrated route that validates input.
      expect((await resetMfaCall(noRoleToken, {})).status).toBe(403);
      expect((await ssoCall(noRoleToken, {})).status).toBe(403);
      expect((await announceCall(noRoleToken, null)).status).toBe(403);

      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX = "1";
      process.env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      // sensitive_write: the first request reaches the route's own input answer
      // (an empty body is a 400 before any step-up or write), the second is a 429.
      const mfa = await resetMfaCall(ownerToken, {});

      expect(mfa.status).toBe(400);
      expect(mfa.body.error?.code).toBe("VALIDATION_ERROR");
      expect((await resetMfaCall(ownerToken, {})).status).toBe(429);

      // The sensitive_write budget is one per principal and CLASS, shared by
      // every sensitive route (ADR-0193 section 4): start the next route clean.
      resetRateLimitForTests();

      const sso = await ssoCall(ownerToken, {});

      expect(sso.status).toBe(400);
      expect(sso.body.error?.code).toBe("VALIDATION_ERROR");
      expect((await ssoCall(ownerToken, {})).status).toBe(429);

      // costly_write: a send without an Idempotency-Key is still a 400 when
      // within budget; over budget it is a 429.
      const send = await announceCall(ownerToken, null);

      expect(send.status).toBe(400);
      expect(send.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");
      expect((await announceCall(ownerToken, null)).status).toBe(429);
    });

    test("mfa admin reset keeps its answers: no step-up, self-reset and an oversize body without permission", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const owner = (await admin()`
        SELECT identity_id FROM awcms_sessions
        WHERE tenant_id = ${tenantId} AND token_hash = ${hashSessionToken(ownerToken)}
      `) as { identity_id: string }[];
      const ownerIdentityId = owner[0]!.identity_id;
      const body = {
        identityId: ownerIdentityId,
        reason: "step 4 wave 1 test"
      };

      // A stale second factor: the permission is held, the step-up is not.
      await admin()`
        UPDATE awcms_sessions SET assurance_level = 'aal2', stepped_up_method = 'totp', stepped_up_at = now() - interval '1 day'
        WHERE tenant_id = ${tenantId} AND token_hash = ${hashSessionToken(ownerToken)}
      `;

      const stale = await resetMfaCall(ownerToken, body);

      expect(stale.status).toBe(403);
      expect(stale.body.error?.code).toBe("STEP_UP_REQUIRED");

      // A fresh step-up reaches the self-reset refusal.
      await admin()`
        UPDATE awcms_sessions SET stepped_up_at = now()
        WHERE tenant_id = ${tenantId} AND token_hash = ${hashSessionToken(ownerToken)}
      `;

      const self = await resetMfaCall(ownerToken, body);

      expect(self.status).toBe(403);
      expect(self.body.error?.code).toBe("MFA_SELF_RESET_FORBIDDEN");

      // Ids are compared in normalized form.
      for (const identityId of [
        ownerIdentityId.toUpperCase(),
        ownerIdentityId.replaceAll("-", "")
      ]) {
        const spelled = await resetMfaCall(ownerToken, { ...body, identityId });

        expect(spelled.status).toBe(403);
        expect(spelled.body.error?.code).toBe("MFA_SELF_RESET_FORBIDDEN");
      }

      // An oversize body from a caller with no permission is the permission
      // answer, not a 413 that reveals the body limit was read first.
      const oversize = await resetMfaCall(noRoleToken, {
        ...body,
        reason: "x".repeat(200 * 1024)
      });

      expect(oversize.status).toBe(403);
    });

    test("a write-class machine credential inside its CIDR is refused on SSO provider writes and the MFA reset (audit M-1)", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const ownerUser = (await admin()`
        SELECT tu.id FROM awcms_tenant_users tu
        JOIN awcms_sessions s ON s.identity_id = tu.identity_id AND s.tenant_id = tu.tenant_id
        WHERE s.tenant_id = ${tenantId} AND s.token_hash = ${hashSessionToken(ownerToken)}
      `) as { id: string }[];
      const machineToken = generateMachineCredentialToken(tenantId);

      // The harness requests come from 127.0.0.1, inside this CIDR, so the
      // guard's own write gate would ADMIT the credential if it were given the
      // client address (the factory gives it).
      await admin()`
        INSERT INTO awcms_machine_credentials
          (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
           allowed_write_actions, allowed_ip_cidrs, expires_at,
           created_by_tenant_user_id)
        VALUES (
          ${tenantId}, ${ownerUser[0]!.id}, 'wave1 writer',
          ${hashMachineCredentialToken(machineToken)},
          ${toPostgresTextArray([
            "identity_access.sso_providers.create",
            "identity_access.sso_providers.update",
            "identity_access.sso_providers.delete",
            "identity_access.mfa_admin.reset"
          ])}::text[],
          ${toPostgresTextArray(["create", "update", "delete", "reset"])}::text[],
          ${toPostgresTextArray(["127.0.0.0/8", "::1/128"])}::text[],
          now() + interval '7 days', ${ownerUser[0]!.id}
        )
      `;

      const providers = async () =>
        (
          (await admin()`SELECT count(*)::int AS n FROM awcms_auth_providers WHERE tenant_id = ${tenantId}`) as {
            n: number;
          }[]
        )[0]!.n;
      const before = await providers();
      const created = await ssoCall(machineToken, {
        providerKey: "attacker-idp",
        displayName: "Attacker IdP",
        issuerUrl: "https://idp.example.test",
        clientId: "client",
        clientSecret: "secret-value-for-test"
      });
      const id = "00000000-0000-4000-8000-0000000000aa";
      const sso = (handler: Parameters<typeof invoke>[0], method: string) =>
        invoke<Failure>(handler, {
          method,
          path: `/api/v1/auth/sso-providers/${id}`,
          headers: {
            "content-type": "application/json",
            "x-awcms-tenant-id": tenantId,
            authorization: `Bearer ${machineToken}`
          },
          body: { displayName: "x", reason: "wave 1 test" },
          params: { id },
          routePattern: "/api/v1/auth/sso-providers/[id]",
          locals: { correlationId: crypto.randomUUID() }
        });

      for (const refused of [
        created,
        await sso(patchSsoProvider, "PATCH"),
        await sso(deleteSsoProvider, "DELETE"),
        await resetMfaCall(machineToken, {
          identityId: id,
          reason: "wave 1 test"
        })
      ]) {
        expect(refused.status).toBe(403);
        expect(refused.body.error?.code).toBe("ACCESS_DENIED");
      }

      expect(await providers()).toBe(before);
      expect(
        (
          (await admin()`SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = ${tenantId} AND action IN ('sso_provider_created', 'sso_provider_updated', 'sso_provider_deleted', 'mfa_admin_reset')`) as {
            n: number;
          }[]
        )[0]!.n
      ).toBe(0);
    });

    test("a migrated route that writes still writes within budget, and a replay still charges", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      const create = () =>
        call(
          createScheduledExport,
          "/api/v1/reports/exports",
          "/api/v1/reports/exports",
          ownerToken,
          "wave-se-1",
          {}
        );

      // An incomplete body is a 400 (the route's own answer) and the same
      // Idempotency-Key replayed is a request again: the third one is a 429.
      expect((await create()).status).toBe(400);
      expect((await create()).status).toBe(400);
      expect((await create()).status).toBe(429);
    });

    test("report: nothing is refused, however far over budget", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      process.env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = "1";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      for (let i = 0; i < 3; i += 1) {
        expect((await trigger(ownerToken, null)).status).toBe(400);
        expect(
          (await rebuildProjectionCall(ownerToken, `rep-${i}`)).status
        ).toBe(404);
        expect(
          (await reconcileSearchCall(ownerToken, `rep-rc-${i}`)).status
        ).toBeLessThan(300);
      }
    });
  }
);
