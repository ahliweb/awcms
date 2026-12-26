/**
 * #1642 (S4 of #1531) — the inactivity timeout, against a real PostgreSQL and
 * as the runtime role.
 *
 * The idle bound is read from the database on every request (no cache), so
 * these tests move `last_seen_at` backwards with the admin connection and ask
 * the ordinary readers whether the session is still live. Time is the DATABASE
 * clock on both sides, exactly as in production.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resolveActiveSession } from "../../src/modules/identity-access/application/session-lookup";
import { listOwnSessions } from "../../src/modules/identity-access/application/session-directory";
import { withoutSessionActivity } from "../../src/modules/identity-access/application/session-activity";
import {
  resetSessionIdleWarningsForTests,
  SESSION_IDLE_ENV
} from "../../src/modules/identity-access/application/session-idle-policy";

const TENANT = "c5555555-5555-4555-8555-555555555555";
const TOKEN = generateSessionToken();

let identityId = "";

async function seed(assurance: "aal1" | "aal2"): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'idle-tenant', 'Idle Tenant')
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Idle Person')
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'idle@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  identityId = identity[0]!.id;

  await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identityId})
  `;

  if (assurance === "aal1") {
    await admin`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${TENANT}, ${identityId}, ${hashSessionToken(TOKEN)}, now() + interval '2 days')
    `;
  } else {
    await admin`
      INSERT INTO awcms_sessions
        (tenant_id, identity_id, token_hash, expires_at, assurance_level,
         last_authenticated_at, stepped_up_at, stepped_up_method)
      VALUES (${TENANT}, ${identityId}, ${hashSessionToken(TOKEN)},
              now() + interval '2 days', 'aal2', now(), now(), 'totp')
    `;
  }
}

async function idleFor(minutes: number): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_sessions
    SET last_seen_at = now() - ${minutes} * interval '1 minute'
    WHERE tenant_id = ${TENANT}
  `;
}

async function lastSeenAgeSec(): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT EXTRACT(EPOCH FROM now() - last_seen_at)::float AS age
    FROM awcms_sessions WHERE tenant_id = ${TENANT}
  `) as { age: number }[];

  return rows[0]!.age;
}

function resolve() {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    resolveActiveSession(tx, TENANT, hashSessionToken(TOKEN), new Date())
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("session inactivity timeout", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  afterEach(() => {
    delete process.env[SESSION_IDLE_ENV.aal1];
    delete process.env[SESSION_IDLE_ENV.aal2];
    resetSessionIdleWarningsForTests();
  });

  test("a fresh session is live and carries an activity stamp from its insert", async () => {
    await seed("aal2");

    expect(await resolve()).not.toBeNull();
    expect(await lastSeenAgeSec()).toBeLessThan(60);
  });

  test("aal2: idle past one hour is refused; just under it is not", async () => {
    await seed("aal2");

    await idleFor(59);
    expect(await resolve()).not.toBeNull();

    await idleFor(61);
    expect(await resolve()).toBeNull();
  });

  test("aal1: one hour idle is fine, past twelve hours is refused", async () => {
    await seed("aal1");

    await idleFor(61);
    expect(await resolve()).not.toBeNull();

    await idleFor(12 * 60 + 1);
    expect(await resolve()).toBeNull();
  });

  test("the bound is configurable and read on every request", async () => {
    await seed("aal2");
    await idleFor(31);

    expect(await resolve()).not.toBeNull();

    // That request slid the clock; go idle again before tightening the bound.
    await idleFor(31);
    process.env[SESSION_IDLE_ENV.aal2] = "30";
    expect(await resolve()).toBeNull();
  });

  test("an out-of-range bound falls back to the default, not to the value", async () => {
    await seed("aal2");
    await idleFor(61);

    process.env[SESSION_IDLE_ENV.aal2] = "600";
    expect(await resolve()).toBeNull();
  });

  test("activity slides the clock, at most once per minute", async () => {
    await seed("aal2");

    await idleFor(50);
    expect(await resolve()).not.toBeNull();
    // Stamped by that request: the session is fresh again.
    expect(await lastSeenAgeSec()).toBeLessThan(60);

    // Within the minute: not rewritten.
    await getAdminSql()`
      UPDATE awcms_sessions SET last_seen_at = now() - interval '30 seconds'
      WHERE tenant_id = ${TENANT}
    `;
    expect(await resolve()).not.toBeNull();
    expect(await lastSeenAgeSec()).toBeGreaterThanOrEqual(29);
  });

  test("an idle session also vanishes from the person's own session list", async () => {
    await seed("aal2");
    await idleFor(61);

    const listed = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      listOwnSessions(tx, TENANT, hashSessionToken(TOKEN), new Date())
    );

    // `null`: the caller itself no longer resolves.
    expect(listed).toBeNull();
  });

  test("a refused idle session is not resurrected by the stamp", async () => {
    await seed("aal2");
    await idleFor(61);

    expect(await resolve()).toBeNull();
    expect(await lastSeenAgeSec()).toBeGreaterThan(60 * 60);
  });

  test("a background request is checked but does not slide the clock", async () => {
    await seed("aal2");
    await idleFor(50);

    const live = await withoutSessionActivity(() => resolve());

    expect(live).not.toBeNull();
    expect(await lastSeenAgeSec()).toBeGreaterThan(49 * 60);

    await idleFor(61);
    expect(await withoutSessionActivity(() => resolve())).toBeNull();
  });

  test("an idle refusal is stamped revoked, so loosening the bound does not revive it", async () => {
    await seed("aal2");
    await idleFor(45);

    process.env[SESSION_IDLE_ENV.aal2] = "30";
    expect(await resolve()).toBeNull();

    const rows = (await getAdminSql()`
      SELECT revoked_at FROM awcms_sessions WHERE tenant_id = ${TENANT}
    `) as { revoked_at: Date | null }[];
    expect(rows[0]!.revoked_at).not.toBeNull();

    delete process.env[SESSION_IDLE_ENV.aal2];
    expect(await resolve()).toBeNull();
  });

  test("an unknown token revokes nothing", async () => {
    await seed("aal2");

    expect(
      await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        resolveActiveSession(tx, TENANT, hashSessionToken("other"), new Date())
      )
    ).toBeNull();
    expect(await resolve()).not.toBeNull();
  });
});
