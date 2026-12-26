/**
 * The cost of a credential before it is verified, through the real
 * `src/middleware.ts`, the real routes and the real lookups: nothing reaches the
 * database for a value that cannot be a credential, and an address that floods
 * with unknown ones never signs its other users out.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test
} from "bun:test";

import {
  FAILED_CREDENTIAL_LIMIT,
  FAILED_CREDENTIAL_QUEUE_LIMIT,
  presentCredential,
  resetPresentedCredentialsForTests,
  runWithCredentialSource
} from "../../src/lib/auth/presented-credential";
import {
  generateMachineCredentialToken,
  hashMachineCredentialToken
} from "../../src/lib/auth/machine-credential-token";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import {
  getDatabaseCircuitBreaker,
  resetDatabaseCircuitBreakerForTests
} from "../../src/lib/database/circuit-breaker";
import { withTenant } from "../../src/lib/database/tenant-context";
import {
  rateLimitKeyForIp,
  resetRateLimitForTests
} from "../../src/lib/security/rate-limit";
import { GET as domainsGET } from "../../src/pages/api/v1/tenant/domains/index";
import { GET as meGET } from "../../src/pages/api/v1/auth/me";
import { POST as logoutPOST } from "../../src/pages/api/v1/auth/logout";
import { POST as submitReviewPOST } from "../../src/pages/api/v1/blog/posts/[id]/submit-review";
import { GET as preferencesGET } from "../../src/pages/api/v1/auth/preferences";
import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

mock.module("astro:middleware", () => ({
  defineMiddleware: (handler: unknown) => handler
}));

const suite = integrationEnabled ? describe : describe.skip;

const TENANT = "66666666-6666-4666-8666-666666666666";
const SHARED_ADDRESS = "203.0.113.40";

type Handler = (context: never) => Response | Promise<Response>;
type OnRequest = (
  context: object,
  next: () => Promise<Response>
) => Promise<Response>;

let onRequest: OnRequest;
let sessionToken: string;
let machineToken: string;

/** One request through the middleware, as Astro runs it. */
async function send(
  handler: Handler,
  path: string,
  options: { bearer?: string; cookie?: string; method?: string } = {}
): Promise<Response> {
  const cookies = createCookieJar();
  if (options.cookie !== undefined) {
    cookies.set("awcms_session", options.cookie);
    cookies.set("awcms_tenant_id", TENANT);
  }
  const url = new URL(path, "http://localhost");
  const context = {
    request: new Request(url, {
      method: options.method ?? "GET",
      headers: {
        "x-awcms-tenant-id": TENANT,
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {})
      }
    }),
    url,
    routePattern: path,
    params: { id: crypto.randomUUID() },
    locals: {},
    cookies,
    clientAddress: SHARED_ADDRESS,
    redirect: (location: string) =>
      new Response(null, { status: 302, headers: { location } })
  };

  return onRequest(context, async () => handler(context as never));
}

const page: Handler = () => new Response("page");

/** Sends more unknown credentials at once than the lane of a source holds. */
function flood(count: number): Promise<number[]> {
  return Promise.all(
    Array.from(
      { length: count },
      async () =>
        (
          await send(domainsGET as Handler, "/api/v1/tenant/domains", {
            bearer: generateSessionToken()
          })
        ).status
    )
  );
}

suite("a presented credential, through the middleware", () => {
  beforeAll(async () => {
    ({ onRequest } = (await import("../../src/middleware")) as unknown as {
      onRequest: OnRequest;
    });
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    const admin = getHandlerAdminSql();
    const [profile, identity, tenantUser] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID()
    ];
    sessionToken = generateSessionToken();
    machineToken = generateMachineCredentialToken(TENANT);

    await admin`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${TENANT}, 'lane', 'Lane', 'Lane', 'active', 'en', 'light')
    `;
    await admin`
      INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name, status)
      VALUES (${profile}, ${TENANT}, 'person', 'Colleague', 'active')
    `;
    await admin`
      INSERT INTO awcms_identities
        (id, tenant_id, profile_id, login_identifier, password_hash, status)
      VALUES (${identity}, ${TENANT}, ${profile}, 'colleague@example.com', 'x', 'active')
    `;
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
      VALUES (${tenantUser}, ${TENANT}, ${identity}, 'active')
    `;
    await admin`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${TENANT}, ${identity}, ${hashSessionToken(sessionToken)},
              ${new Date(Date.now() + 3_600_000)})
    `;
    await admin`
      INSERT INTO awcms_machine_credentials
        (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
         expires_at, created_by_tenant_user_id)
      VALUES (${TENANT}, ${tenantUser}, 'lane',
              ${hashMachineCredentialToken(machineToken)},
              ARRAY['tenant_domain.domains.read'],
              ${new Date(Date.now() + 3_600_000)}, ${tenantUser})
    `;
  });

  afterAll(async () => {
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  beforeEach(() => {
    resetPresentedCredentialsForTests();
    resetRateLimitForTests();
    resetDatabaseCircuitBreakerForTests();
  });

  test("a value that cannot be a credential is answered while the database refuses all work", async () => {
    const breaker = getDatabaseCircuitBreaker();
    for (let failure = 0; failure < 100; failure += 1)
      breaker.recordFailure(new Date());
    const routes: [string, Handler, string][] = [
      ["/api/v1/tenant/domains", domainsGET as Handler, "GET"],
      ["/api/v1/auth/preferences", preferencesGET as Handler, "GET"],
      ["/api/v1/auth/me", meGET as Handler, "GET"],
      ["/api/v1/auth/logout", logoutPOST as Handler, "POST"],
      [
        "/api/v1/blog/posts/x/submit-review",
        submitReviewPOST as Handler,
        "POST"
      ]
    ];

    for (const [path, handler, method] of routes) {
      const status = async (bearer: string) =>
        (await send(handler, path, { bearer, method })).status;

      // The database would be asked about a real one, and refuses.
      expect([path, await status(sessionToken)]).toEqual([path, 503]);
      expect([path, await status("nonsense")]).toEqual([path, 401]);
    }
  });

  test("an admin page redirects for such a cookie, as for none", async () => {
    const response = await send(page, "/admin", { cookie: "nonsense" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login");
  });

  test("a flood is held back, and the signed-in colleagues at that address are not", async () => {
    const session = () =>
      send(meGET as Handler, "/api/v1/auth/me", { bearer: sessionToken });
    const machine = () =>
      send(domainsGET as Handler, "/api/v1/tenant/domains", {
        bearer: machineToken
      });
    const screen = () => send(page, "/admin", { cookie: sessionToken });

    expect((await session()).status).toBe(200);
    // 200 or 403: signed in either way.
    const machineStatus = (await machine()).status;
    expect([200, 403]).toContain(machineStatus);

    await flood(FAILED_CREDENTIAL_LIMIT + 1);
    const flooding = flood(100);
    const colleagues = await Promise.all([
      session(),
      machine(),
      screen(),
      session(),
      screen()
    ]);
    const statuses = await flooding;

    expect(colleagues.map((response) => response.status)).toEqual([
      200,
      machineStatus,
      200,
      200,
      200
    ]);
    expect(statuses.filter((status) => status === 401)).toHaveLength(
      1 + FAILED_CREDENTIAL_QUEUE_LIMIT
    );
    expect(statuses.filter((status) => status === 429)).toHaveLength(
      99 - FAILED_CREDENTIAL_QUEUE_LIMIT
    );
  });

  test("an admin page that has to wait says so instead of signing the user out", async () => {
    await flood(FAILED_CREDENTIAL_LIMIT + 1);
    // One lookup that does not end, so the queue behind it fills up and stays.
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const holder = runWithCredentialSource(
      () => rateLimitKeyForIp(SHARED_ADDRESS),
      async () => {
        presentCredential(generateSessionToken());

        return withTenant(getHandlerDatabaseClient(), TENANT, () => ended);
      }
    );
    const waiting = flood(FAILED_CREDENTIAL_QUEUE_LIMIT);
    const overflow = await flood(1);
    const first = await send(page, "/admin", { cookie: sessionToken });
    end();
    await Promise.all([holder, waiting]);
    const again = await send(page, "/admin", { cookie: sessionToken });

    expect(overflow).toEqual([429]);
    expect(first.status).toBe(429);
    expect(first.headers.get("refresh")).toBe("1");
    expect(first.headers.get("set-cookie")).toBeNull();
    expect(again.status).toBe(200);
  });

  test("unknown session cookies on admin pages count as well", async () => {
    await Promise.all(
      Array.from({ length: FAILED_CREDENTIAL_LIMIT + 1 }, () =>
        send(page, "/admin", { cookie: generateSessionToken() })
      )
    );

    expect(await flood(60)).toContain(429);
  });
});
