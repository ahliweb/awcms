/**
 * ADR-0193 step 1: the default per-principal route rate limit, through the REAL
 * `defineTenantRoute` factory against a real PostgreSQL (WORLD-2 of the harness).
 *
 * Driven through `POST /api/v1/booking/resource-pools` (a plain `write` route
 * with an `Idempotency-Key`). Proves, in enforce mode: an exhausted budget is a
 * 429 with `Retry-After` that records NO idempotency row and writes nothing; a
 * request the guard denies never charges; and in report mode nothing is ever
 * refused. Keyed-apart principals and Redis-down classes are covered DB-free in
 * `tests/route-rate-limit.test.ts`.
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
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { setRouteRateLimitFenceGapForTests } from "../../src/modules/_shared/route-rate-limit";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as postPool } from "../../src/pages/api/v1/booking/resource-pools/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

let tenantId = "";
let ownerToken = "";
let noRoleToken = "";
let sequence = 0;

const suite = integrationEnabled ? describe : describe.skip;
let ready = false;
const admin = () => getHandlerAdminSql();

function createPool(token: string, key: string) {
  sequence += 1;

  return invoke<{ error?: { code: string } }>(postPool, {
    method: "POST",
    path: "/api/v1/booking/resource-pools",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": key
    },
    body: { code: `rl${sequence}`, name: `Pool ${sequence}` },
    routePattern: "/api/v1/booking/resource-pools",
    locals: { correlationId: crypto.randomUUID() }
  });
}

async function count(sql: string, key?: string): Promise<number> {
  const rows =
    key === undefined
      ? await admin()`SELECT count(*)::int AS n FROM awcms_booking_resource_pools WHERE tenant_id = ${tenantId}`
      : await admin()`SELECT count(*)::int AS n FROM awcms_idempotency_keys WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}`;

  void sql;

  return (rows[0] as { n: number }).n;
}

const savedEnv = {
  mode: process.env.ROUTE_RATE_LIMIT_MODE,
  write: process.env.ROUTE_WRITE_RATE_LIMIT_MAX
};

function restoreEnv(): void {
  for (const [name, value] of [
    ["ROUTE_RATE_LIMIT_MODE", savedEnv.mode],
    ["ROUTE_WRITE_RATE_LIMIT_MAX", savedEnv.write]
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

suite(
  "default route rate limit through defineTenantRoute (ADR-0193 step 1)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "rl-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "RL Co",
            tenantCode: "rl-co",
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
      VALUES (${tenantId}, ${profile[0]!.id}, 'rl-norole@example.com', 'x') RETURNING id
    `) as { id: string }[];

      await sql`INSERT INTO awcms_tenant_users (tenant_id, identity_id) VALUES (${tenantId}, ${identity[0]!.id})`;

      noRoleToken = generateSessionToken();

      await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
    `;
    });

    afterEach(() => {
      setRouteRateLimitFenceGapForTests(null);
      restoreEnv();
      resetRateLimitForTests();
    });

    afterAll(async () => {
      setRouteRateLimitFenceGapForTests(null);
      restoreEnv();
      await teardownHandlerDatabase();
    });

    test("enforce: an exhausted budget is a 429 with Retry-After, no idempotency row, no write", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      // The committed 429 gap is zero (ADR-0193 step 3), so the runtime fence is
      // open and enforce refuses without any test seam.
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      const before = await count("pools");

      expect((await createPool(ownerToken, "k-1")).status).toBeLessThan(300);
      expect((await createPool(ownerToken, "k-2")).status).toBeLessThan(300);

      const refused = await createPool(ownerToken, "k-3");

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);
      expect(await count("pools")).toBe(before + 2);
      expect(await count("idem", "k-3")).toBe(0);
      expect(await count("idem", "k-1")).toBe(1);
    });

    test("enforce: a request the guard denies never charges the budget", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      // The committed 429 gap is zero (ADR-0193 step 3), so the runtime fence is
      // open and enforce refuses without any test seam.
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      for (let i = 0; i < 6; i += 1) {
        // Always 403, never 429: a charged denial would exhaust the budget of 2.
        expect((await createPool(noRoleToken, `deny-${i}`)).status).toBe(403);
      }
    });

    test("enforce is clamped to report by the runtime fence while the 429 gap is open", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      // A non-zero gap through the test seam (restored by afterEach).
      setRouteRateLimitFenceGapForTests(3);
      resetRateLimitForTests();

      for (let i = 0; i < 3; i += 1) {
        expect(
          (await createPool(ownerToken, `fence-${i}`)).status
        ).toBeLessThan(300);
      }
    });

    test("report: nothing is ever refused, however far over budget", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      for (let i = 0; i < 4; i += 1) {
        expect((await createPool(ownerToken, `rep-${i}`)).status).toBeLessThan(
          300
        );
      }
    });
  }
);
