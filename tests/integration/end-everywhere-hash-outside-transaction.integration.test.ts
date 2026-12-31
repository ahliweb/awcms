/**
 * Issue #1962 (second slice) — the current-password re-authentication of
 * `POST /api/v1/auth/sessions/end-everywhere` verifies argon2id OUTSIDE its
 * transactions (the same `verifyCurrentPassword` two-pass flow as own-password
 * change and MFA enrolment), and a proof that went stale is refused.
 *
 * Each test pauses a real request between its two transactions by holding the
 * only hashing slot, changes the account underneath it, lets it finish, and
 * asserts what PostgreSQL holds.
 *
 * WORLD 2 (see harness.ts): real handlers against the migrated `DATABASE_URL`
 * database. Skipped unless `DATABASE_URL` is set and carries the schema.
 */
import { randomBytes } from "node:crypto";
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
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as endEverywhere } from "../../src/pages/api/v1/auth/sessions/end-everywhere";
import { PASSWORD_HASH_OPTIONS } from "../../src/lib/auth/password";
import {
  acquirePasswordHashSlot,
  getPasswordHashGateSaturation,
  resetPasswordHashGateForTests,
  type PasswordHashSlot
} from "../../src/lib/auth/password-hash-gate";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { getWorkClassSaturation } from "../../src/lib/database/work-class";

// Built at runtime: GitGuardian scans every committed literal.
const RUN_SECRET = randomBytes(12).toString("hex");
const OWNER_PASSWORD = `${RUN_SECRET}-Own1!`;
const REPLACED_PASSWORD = `${RUN_SECRET}-Rep2!`;
const WRONG_PASSWORD = `${RUN_SECRET}-Bad3!`;
const LOGIN_IDENTIFIER = "owner@example.com";
const EMAIL = LOGIN_IDENTIFIER.trim().toLowerCase();

let ready = false;
const suite = integrationEnabled ? describe : describe.skip;

type Session = { tenantId: string; token: string };

async function signIn(tenantId: string): Promise<Session> {
  const response = await invoke<{ data: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier: LOGIN_IDENTIFIER, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(response.status).toBe(200);

  return { tenantId, token: response.body.data.token };
}

/** A tenant with one owner, signed in twice: the caller and "another device". */
async function bootstrapSessions(): Promise<{
  caller: Session;
  other: Session;
}> {
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Acme",
      tenantCode: "acme",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: LOGIN_IDENTIFIER,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
  const caller = await signIn(tenantId);
  const other = await signIn(tenantId);

  return { caller, other };
}

function endAll(session: Session, currentPassword: string) {
  return invoke<{
    error?: { code: string };
    data?: { revokedCount: number };
  }>(endEverywhere, {
    method: "POST",
    path: "/api/v1/auth/sessions/end-everywhere",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": session.tenantId,
      authorization: `Bearer ${session.token}`,
      "idempotency-key": crypto.randomUUID()
    },
    body: { currentPassword }
  });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await Bun.sleep(5);
  }
}

async function pauseHashing(): Promise<PasswordHashSlot> {
  resetPasswordHashGateForTests({
    maxConcurrency: 1,
    maxQueueDepth: 8,
    queueTimeoutMs: 30_000
  });

  return acquirePasswordHashSlot();
}

async function waitForQueued(n: number): Promise<void> {
  await waitUntil(() => getPasswordHashGateSaturation().queued === n);
}

function interactiveActive(): number {
  return getWorkClassSaturation().find((s) => s.workClass === "interactive")!
    .active;
}

async function revokedSessionCount(session: Session): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_sessions
    WHERE tenant_id = ${session.tenantId}
      AND token_hash = ${hashSessionToken(session.token)}
      AND revoked_at IS NOT NULL
  `) as { n: number }[];

  return rows[0]!.n;
}

async function reauthFailures(session: Session): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT reauth_failed_count FROM awcms_sessions
    WHERE tenant_id = ${session.tenantId}
      AND token_hash = ${hashSessionToken(session.token)}
  `) as { reauth_failed_count: number }[];

  return rows[0]!.reauth_failed_count;
}

suite(
  "end-everywhere re-authentication: argon2id outside the transactions (Issue #1962)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
    });

    beforeEach(async () => {
      if (!ready) return;
      await resetHandlerDatabase();
      resetPasswordHashGateForTests();
    });

    afterEach(() => {
      resetPasswordHashGateForTests();
    });

    afterAll(async () => {
      if (!integrationEnabled) return;
      await teardownHandlerDatabase();
    });

    test("while the verify runs the request holds no interactive slot and no open transaction", async () => {
      if (!ready) return;

      const { caller } = await bootstrapSessions();
      const originalVerify = Bun.password.verify;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;

      (Bun.password as { verify: typeof Bun.password.verify }).verify = async (
        ...args
      ) => {
        entered = true;
        await held;
        return originalVerify(...args);
      };

      try {
        const pending = endAll(caller, OWNER_PASSWORD);

        await waitUntil(() => entered);

        expect(interactiveActive()).toBe(0);

        const inTransaction = (await getHandlerAdminSql()`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND state LIKE 'idle in transaction%'
      `) as { n: number }[];
        expect(inTransaction[0]!.n).toBe(0);

        release();
        expect((await pending).status).toBe(200);
      } finally {
        (Bun.password as { verify: typeof Bun.password.verify }).verify =
          originalVerify;
        release();
      }
    });

    test("the right password ends the other sessions and keeps the caller's", async () => {
      if (!ready) return;

      const { caller, other } = await bootstrapSessions();
      const response = await endAll(caller, OWNER_PASSWORD);

      expect(response.status).toBe(200);
      expect(response.body.data?.revokedCount).toBeGreaterThanOrEqual(1);
      expect(await revokedSessionCount(other)).toBe(1);
      expect(await revokedSessionCount(caller)).toBe(0);
    });

    test("a wrong password revokes nothing and is charged to the session's budget", async () => {
      if (!ready) return;

      const { caller, other } = await bootstrapSessions();
      const response = await endAll(caller, WRONG_PASSWORD);

      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe("INVALID_CREDENTIALS");
      expect(await revokedSessionCount(other)).toBe(0);
      expect(await reauthFailures(caller)).toBe(1);
    });

    test("a flood of wrong guesses spends the session's budget exactly once and ends the session", async () => {
      if (!ready) return;

      const { caller, other } = await bootstrapSessions();

      // Five in parallel (the route's per-source limit): each verifies outside a
      // transaction, then charges the budget under the principal lock, so the
      // charges are serialized and the third one ends the session.
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => endAll(caller, WRONG_PASSWORD))
      );

      for (const response of responses) {
        expect([400, 401]).toContain(response.status);
      }

      // The budget is 3 (`AUTH_REAUTH_MAX_FAILURES_PER_SESSION` default): it is
      // spent, the caller's session is ended, and no guess revoked anything else.
      expect(await reauthFailures(caller)).toBe(3);
      expect(await revokedSessionCount(caller)).toBe(1);
      expect(await revokedSessionCount(other)).toBe(0);
    });

    test("a credential replaced between the passes refuses the stale proof and revokes nothing", async () => {
      if (!ready) return;

      const { caller, other } = await bootstrapSessions();
      const slot = await pauseHashing();
      const pending = endAll(caller, OWNER_PASSWORD);

      await waitForQueued(1);

      // Replaced WITHOUT advancing the epoch, so the session itself stays live
      // and only the proof goes stale.
      const hash = await Bun.password.hash(
        REPLACED_PASSWORD,
        PASSWORD_HASH_OPTIONS
      );

      await getHandlerAdminSql().begin(async (tx) => {
        await tx`
      SELECT set_config('app.current_tenant_id', tenant_id::text, true)
      FROM awcms_identities WHERE lower(login_identifier) = ${EMAIL} LIMIT 1
    `;
        await tx`
          UPDATE awcms_principals SET password_hash = ${hash}
          WHERE email_normalized = ${EMAIL}
        `;
      });
      await getHandlerAdminSql()`
      UPDATE awcms_identities SET password_hash = ${hash}
      WHERE lower(login_identifier) = ${EMAIL}
    `;
      slot.release();

      const response = await pending;

      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe("INVALID_CREDENTIALS");
      expect(await revokedSessionCount(other)).toBe(0);
      expect(await reauthFailures(caller)).toBe(1);
    });
  }
);
