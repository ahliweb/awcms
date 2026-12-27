/**
 * `/admin/*` when the session cannot be looked up: the middleware answers 503,
 * not a redirect to `/login`, and renders nothing. A session that was looked up
 * and is not there still goes to `/login`.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import {
  closeDatabaseClients,
  getDatabaseClient
} from "../../src/lib/database/client";
import {
  getDatabaseCircuitBreaker,
  resetDatabaseCircuitBreakerForTests
} from "../../src/lib/database/circuit-breaker";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

mock.module("astro:middleware", () => ({
  defineMiddleware: (handler: unknown) => handler
}));

const suite = integrationEnabled ? describe : describe.skip;

const TENANT = "65656565-6565-4565-8565-656565656565";

type OnRequest = (
  context: object,
  next: () => Promise<Response>
) => Promise<Response>;

let onRequest: OnRequest;
let liveToken: string;
let expiredToken: string;

async function admin(token: string, tenant = TENANT, locale?: string) {
  const cookies = createCookieJar();
  cookies.set("awcms_session", token);
  cookies.set("awcms_tenant_id", tenant);
  if (locale) cookies.set("awcms_locale", locale);
  const url = new URL("http://localhost/admin");
  let rendered = false;

  const response = await onRequest(
    {
      request: new Request(url),
      url,
      routePattern: "/admin",
      params: {},
      locals: {},
      cookies,
      clientAddress: "203.0.113.50",
      redirect: (location: string) =>
        new Response(null, { status: 302, headers: { location } })
    },
    async () => {
      rendered = true;
      return new Response("page");
    }
  );

  return { response, rendered };
}

suite("/admin when the session cannot be looked up", () => {
  beforeAll(async () => {
    ({ onRequest } = (await import("../../src/middleware")) as unknown as {
      onRequest: OnRequest;
    });
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    const sql = getHandlerAdminSql();
    const [profile, identity] = [crypto.randomUUID(), crypto.randomUUID()];
    liveToken = generateSessionToken();
    expiredToken = generateSessionToken();

    await sql`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${TENANT}, 'down', 'Down', 'Down', 'active', 'en', 'light')
    `;
    await sql`
      INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name, status)
      VALUES (${profile}, ${TENANT}, 'person', 'Member', 'active')
    `;
    await sql`
      INSERT INTO awcms_identities
        (id, tenant_id, profile_id, login_identifier, password_hash, status)
      VALUES (${identity}, ${TENANT}, ${profile}, 'member@example.com', 'x', 'active')
    `;
    await sql`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id, status)
      VALUES (${TENANT}, ${identity}, 'active')
    `;
    await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${TENANT}, ${identity}, ${hashSessionToken(liveToken)},
              ${new Date(Date.now() + 3_600_000)}),
             (${TENANT}, ${identity}, ${hashSessionToken(expiredToken)},
              ${new Date(Date.now() - 3_600_000)})
    `;
  });

  afterAll(async () => {
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  test("a live session renders the page", async () => {
    const { response, rendered } = await admin(liveToken);

    expect(response.status).toBe(200);
    expect(rendered).toBe(true);
  });

  test("an absent or expired session goes to /login", async () => {
    for (const token of [generateSessionToken(), expiredToken]) {
      const { response, rendered } = await admin(token);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/login");
      expect(rendered).toBe(false);
    }
  });

  test("a tenant cookie that is not an id goes to /login", async () => {
    const { response } = await admin(liveToken, "not-an-id");

    expect(response.status).toBe(302);
  });

  test("a failure that is not the database being unavailable goes to /login", async () => {
    const sql = getHandlerAdminSql();
    await sql`ALTER TABLE awcms_sessions RENAME TO awcms_sessions_away`;

    try {
      const { response, rendered } = await admin(liveToken);

      expect(response.status).toBe(302);
      expect(rendered).toBe(false);
    } finally {
      await sql`ALTER TABLE awcms_sessions_away RENAME TO awcms_sessions`;
    }
  });

  test("a database that cannot be reached answers 503", async () => {
    await getDatabaseClient().close();

    try {
      const { response, rendered } = await admin(liveToken);

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).not.toBeNull();
      expect(response.headers.get("refresh")).not.toBeNull();
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(rendered).toBe(false);
    } finally {
      await closeDatabaseClients();
      resetDatabaseCircuitBreakerForTests();
    }
  });

  test("the message follows the reader's language", async () => {
    await getDatabaseClient().close();

    try {
      const { response } = await admin(liveToken, TENANT, "id");

      expect(await response.text()).toContain("Sesi tidak dapat diperiksa");
    } finally {
      await closeDatabaseClients();
      resetDatabaseCircuitBreakerForTests();
    }
  });

  test("an open circuit breaker answers 503", async () => {
    for (let failure = 0; failure < 20; failure += 1) {
      getDatabaseCircuitBreaker().recordFailure(new Date());
    }

    try {
      const { response, rendered } = await admin(liveToken);

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).not.toBeNull();
      expect(rendered).toBe(false);
    } finally {
      resetDatabaseCircuitBreakerForTests();
    }
  });
});
