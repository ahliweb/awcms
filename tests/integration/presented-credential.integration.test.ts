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
  checkRateLimit,
  rateLimitKeyForIp,
  resetRateLimitForTests
} from "../../src/lib/security/rate-limit";
import { GET as domainsGET } from "../../src/pages/api/v1/tenant/domains/index";
import { GET as meGET } from "../../src/pages/api/v1/auth/me";
import { POST as logoutPOST } from "../../src/pages/api/v1/auth/logout";
import { POST as submitReviewPOST } from "../../src/pages/api/v1/blog/posts/[id]/submit-review";
import { GET as preferencesGET } from "../../src/pages/api/v1/auth/preferences";
import { GET as introspectGET } from "../../src/pages/api/v1/auth/session";
import { GET as ownSessionsGET } from "../../src/pages/api/v1/auth/sessions/index";
import { GET as pushStreamGET } from "../../src/pages/api/v1/push/stream";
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
const SUSPENDED_TENANT = "67676767-6767-4767-8767-676767676767";
const ABSENT_TENANT = "68686868-6868-4868-8868-686868686868";
const SHARED_ADDRESS = "203.0.113.40";

type Handler = (context: never) => Response | Promise<Response>;
type OnRequest = (
  context: object,
  next: () => Promise<Response>
) => Promise<Response>;

let onRequest: OnRequest;
let sessionToken: string;
let machineToken: string;
let suspendedToken: string;

/** One request through the middleware, as Astro runs it. */
async function send(
  handler: Handler,
  path: string,
  options: {
    bearer?: string;
    cookie?: string;
    method?: string;
    tenant?: string;
  } = {}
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
        "x-awcms-tenant-id": options.tenant ?? TENANT,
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

/**
 * Runs `work` while one lookup of the shared address does not end. If that
 * address is slowed, every other unknown credential is refused until then,
 * however fast or slow the machine is; if it is not, nothing is.
 */
async function whileLaneIsHeld<T>(work: () => Promise<T>): Promise<T> {
  let end = () => {};
  const ended = new Promise<void>((resolve) => (end = resolve));
  let holder: Promise<unknown> = Promise.resolve();
  await new Promise<void>((entered) => {
    holder = runWithCredentialSource(
      { key: () => rateLimitKeyForIp(SHARED_ADDRESS), count: checkRateLimit },
      async () => {
        presentCredential(generateSessionToken());

        return withTenant(getHandlerDatabaseClient(), TENANT, () => {
          entered();

          return ended;
        });
      }
    );
  });

  try {
    return await work();
  } finally {
    end();
    await holder;
  }
}

/** Whether the shared address is slowed, asked with one unknown credential. */
async function isSlowed(): Promise<boolean> {
  const [status] = await whileLaneIsHeld(() => flood(1));

  return status === 429;
}

/** One more than the limit of requests, each read to its end. */
async function repeat(send: () => Promise<Response>): Promise<Response[]> {
  return Promise.all(
    Array.from({ length: FAILED_CREDENTIAL_LIMIT + 1 }, async () => {
      const response = await send();
      await response.clone().text();

      return response;
    })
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
    suspendedToken = generateSessionToken();
    const [suspendedProfile, suspendedIdentity] = [
      crypto.randomUUID(),
      crypto.randomUUID()
    ];
    await admin`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${SUSPENDED_TENANT}, 'stopped', 'Stopped', 'Stopped', 'suspended', 'en', 'light')
    `;
    await admin`
      INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name, status)
      VALUES (${suspendedProfile}, ${SUSPENDED_TENANT}, 'person', 'Member', 'active')
    `;
    await admin`
      INSERT INTO awcms_identities
        (id, tenant_id, profile_id, login_identifier, password_hash, status)
      VALUES (${suspendedIdentity}, ${SUSPENDED_TENANT}, ${suspendedProfile},
              'member@example.com', 'x', 'active')
    `;
    await admin`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${SUSPENDED_TENANT}, ${suspendedIdentity},
              ${hashSessionToken(suspendedToken)},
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
    const [colleagues, flooding] = await whileLaneIsHeld(() =>
      Promise.all([
        Promise.all([session(), machine(), screen(), session(), screen()]),
        flood(FAILED_CREDENTIAL_QUEUE_LIMIT + 40)
      ])
    );

    expect(colleagues.map((response) => response.status)).toEqual([
      200,
      machineStatus,
      200,
      200,
      200
    ]);
    // Nobody unknown got past the lookup that did not end.
    expect(new Set(flooding)).toEqual(new Set([429]));
    expect(await flood(1)).toEqual([401]);
  });

  test("an admin page that has to wait says so instead of signing the user out", async () => {
    await flood(FAILED_CREDENTIAL_LIMIT + 1);
    const first = await whileLaneIsHeld(() =>
      send(page, "/admin", { cookie: sessionToken })
    );
    const again = await send(page, "/admin", { cookie: sessionToken });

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

    expect(await isSlowed()).toBe(true);
  });

  test("an unknown credential counts when the answer is a stream that ends at once", async () => {
    const responses = await repeat(() =>
      send(pushStreamGET as Handler, "/api/v1/push/stream", {
        bearer: generateSessionToken()
      })
    );

    expect(responses.map((response) => response.status)).toEqual(
      Array(FAILED_CREDENTIAL_LIMIT + 1).fill(200)
    );
    expect(await isSlowed()).toBe(true);
  });

  test("a signed-in person whose stream is refused for lack of permission does not count", async () => {
    const responses = await repeat(() =>
      send(pushStreamGET as Handler, "/api/v1/push/stream", {
        bearer: sessionToken
      })
    );

    expect(await responses[0]!.text()).toContain("403");
    expect(await isSlowed()).toBe(false);
  });

  test.each([
    ["does not exist", ABSENT_TENANT],
    ["is suspended", SUSPENDED_TENANT]
  ])(
    "an unknown credential counts when its tenant %s",
    async (_state, tenant) => {
      const responses = await repeat(() =>
        send(preferencesGET as Handler, "/api/v1/auth/preferences", {
          bearer: generateSessionToken(),
          tenant
        })
      );

      expect(responses[0]!.status).toBe(403);
      expect(await isSlowed()).toBe(true);
    }
  );

  test("a real session of a suspended tenant is refused and does not count", async () => {
    const responses = await repeat(() =>
      send(preferencesGET as Handler, "/api/v1/auth/preferences", {
        bearer: suspendedToken,
        tenant: SUSPENDED_TENANT
      })
    );

    expect(responses[0]!.status).toBe(403);
    expect(((await responses[0]!.json()) as any).error.code).toBe(
      "TENANT_SUSPENDED"
    );
    expect(await isSlowed()).toBe(false);
  });

  test.each([
    ["/api/v1/auth/session", introspectGET as Handler],
    ["/api/v1/auth/sessions", ownSessionsGET as Handler]
  ])(
    "somebody who only uses %s stays known at a slowed address",
    async (path, handler) => {
      const own = () => send(handler, path, { bearer: sessionToken });
      expect((await own()).status).toBe(200);
      await flood(FAILED_CREDENTIAL_LIMIT + 1);

      expect((await whileLaneIsHeld(own)).status).toBe(200);
    }
  );
});
