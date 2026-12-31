/**
 * Issue #1962 (second slice) — own-password change runs argon2id OUTSIDE its
 * transactions, and the split opens neither a lost update nor a lock-order
 * deadlock.
 *
 * `POST /api/v1/auth/password/change` verifies the current password and hashes
 * the new one with no transaction open: pass 1 reads and writes nothing, the
 * outside work runs under the `auth_hash` gate, pass 2 takes the PRINCIPAL row
 * lock first, re-reads the credential and writes only if it is still the hash
 * the password was verified against. Each test below pauses a real request
 * between the two passes (by holding the only hashing slot), changes the
 * account underneath it, lets it finish, and asserts what PostgreSQL holds.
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
import { POST as passwordChange } from "../../src/pages/api/v1/auth/password/change";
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
const NEW_PASSWORD = `${RUN_SECRET}-New2!`;
const OTHER_NEW_PASSWORD = `${RUN_SECRET}-Oth3!`;
const REPLACED_PASSWORD = `${RUN_SECRET}-Rep4!`;
const WRONG_PASSWORD = `${RUN_SECRET}-Bad5!`;
const LOGIN_IDENTIFIER = "owner@example.com";
const EMAIL = LOGIN_IDENTIFIER.trim().toLowerCase();

let ready = false;
const suite = integrationEnabled ? describe : describe.skip;

type Session = { tenantId: string; token: string };

async function bootstrapSession(): Promise<Session> {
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
  const session = await signIn(tenantId, OWNER_PASSWORD);

  expect(session).not.toBeNull();

  return { tenantId, token: session!.token };
}

async function signIn(
  tenantId: string,
  password: string
): Promise<Session | null> {
  const response = await invoke<{ data?: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier: LOGIN_IDENTIFIER, password },
    cookies: createCookieJar()
  });

  return response.status === 200
    ? { tenantId, token: response.body.data!.token }
    : null;
}

function change(
  session: Session,
  currentPassword: string,
  newPassword: string
) {
  return invoke<{ error?: { code: string }; data?: { changed: boolean } }>(
    passwordChange,
    {
      method: "POST",
      path: "/api/v1/auth/password/change",
      headers: {
        "content-type": "application/json",
        "x-awcms-tenant-id": session.tenantId,
        authorization: `Bearer ${session.token}`
      },
      body: { currentPassword, newPassword }
    }
  );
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

/** Takes the only hashing slot, so the next request waits in the gate's queue. */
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

/** Fixture hashing goes straight to `Bun.password`: the tests hold the gate on purpose. */
function fixtureHash(password: string): Promise<string> {
  return Bun.password.hash(password, PASSWORD_HASH_OPTIONS);
}

async function storedHashes(): Promise<{
  principal: string | null;
  identity: string;
}> {
  const principal = (await getHandlerAdminSql()`
    SELECT password_hash FROM awcms_principals WHERE email_normalized = ${EMAIL}
  `) as { password_hash: string | null }[];
  const identity = (await getHandlerAdminSql()`
    SELECT password_hash FROM awcms_identities
    WHERE lower(login_identifier) = ${EMAIL}
  `) as { password_hash: string }[];

  return {
    principal: principal[0]!.password_hash,
    identity: identity[0]!.password_hash
  };
}

/** Replaces the live credential WITHOUT touching the epoch (the proof goes stale, the session does not). */
async function replaceCredentialKeepingSessions(
  password: string
): Promise<string> {
  const hash = await fixtureHash(password);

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

  return hash;
}

async function reauthFailures(session: Session): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT reauth_failed_count FROM awcms_sessions
    WHERE tenant_id = ${session.tenantId}
      AND token_hash = ${hashSessionToken(session.token)}
  `) as { reauth_failed_count: number }[];

  return rows[0]!.reauth_failed_count;
}

/** Counts `Bun.password.hash` calls (the new password's hash) for a block. */
function countHashes(): { count: () => number; restore: () => void } {
  const original = Bun.password.hash;
  let calls = 0;

  (Bun.password as { hash: typeof Bun.password.hash }).hash = (...args) => {
    calls += 1;
    return original(...args);
  };

  return {
    count: () => calls,
    restore: () => {
      (Bun.password as { hash: typeof Bun.password.hash }).hash = original;
    }
  };
}

suite(
  "own-password change: argon2id outside the transactions (Issue #1962)",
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

    test("while argon2id runs the request holds no interactive slot and no open transaction", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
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
        const pending = change(session, OWNER_PASSWORD, NEW_PASSWORD);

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

    test("a change replaces the credential: the new password signs in and the old one does not", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
      const response = await change(session, OWNER_PASSWORD, NEW_PASSWORD);

      expect(response.status).toBe(200);
      expect(response.body.data?.changed).toBe(true);
      expect(await signIn(session.tenantId, OWNER_PASSWORD)).toBeNull();
      expect(await signIn(session.tenantId, NEW_PASSWORD)).not.toBeNull();

      const hashes = await storedHashes();

      expect(hashes.principal).toBe(hashes.identity);
      expect(await Bun.password.verify(NEW_PASSWORD, hashes.identity)).toBe(
        true
      );
    });

    test("a wrong current password and a refused new password cost no hash of the new one", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
      const hashes = countHashes();

      try {
        const wrong = await change(session, WRONG_PASSWORD, NEW_PASSWORD);

        expect(wrong.status).toBe(400);
        expect(wrong.body.error?.code).toBe("INVALID_CREDENTIALS");

        // Right current password, new password below the policy minimum.
        const refused = await change(session, OWNER_PASSWORD, "short");

        expect(refused.status).toBe(400);
        expect(refused.body.error?.code).toBe("VALIDATION_ERROR");
        expect(hashes.count()).toBe(0);
      } finally {
        hashes.restore();
      }

      // Neither attempt replaced anything.
      expect(
        await Bun.password.verify(
          OWNER_PASSWORD,
          (await storedHashes()).identity
        )
      ).toBe(true);
    });

    test("a credential replaced between the passes refuses the stale proof, counts it, and is not overwritten", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
      const slot = await pauseHashing();
      const pending = change(session, OWNER_PASSWORD, NEW_PASSWORD);

      await waitForQueued(1);

      const replacedHash =
        await replaceCredentialKeepingSessions(REPLACED_PASSWORD);

      slot.release();

      const response = await pending;

      // The password it verified is no longer anybody's credential: refused like
      // a wrong password, charged to the session's re-authentication budget.
      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe("INVALID_CREDENTIALS");
      expect(await reauthFailures(session)).toBe(1);

      // And the change did NOT overwrite what replaced it.
      const hashes = await storedHashes();

      expect(hashes.principal).toBe(replacedHash);
      expect(hashes.identity).toBe(replacedHash);
      expect(await signIn(session.tenantId, NEW_PASSWORD)).toBeNull();
      expect(await signIn(session.tenantId, REPLACED_PASSWORD)).not.toBeNull();
    });

    test("a credential replaced by a reset (epoch advanced) between the passes ends the change as unauthenticated", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
      const slot = await pauseHashing();
      const pending = change(session, OWNER_PASSWORD, NEW_PASSWORD);

      await waitForQueued(1);

      const replacedHash =
        await replaceCredentialKeepingSessions(REPLACED_PASSWORD);

      await getHandlerAdminSql()`
      UPDATE awcms_principals SET credential_epoch = credential_epoch + 1
      WHERE email_normalized = ${EMAIL}
    `;
      slot.release();

      const response = await pending;

      expect(response.status).toBe(401);
      expect((await storedHashes()).identity).toBe(replacedHash);
    });

    test("two changes racing on one current password: exactly one wins and the loser cannot overwrite it", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
      // One hashing slot and both requests queued behind it: both verify the SAME
      // stored hash and both hash their new password before either writes.
      const slot = await pauseHashing();
      const first = change(session, OWNER_PASSWORD, NEW_PASSWORD);
      const second = change(session, OWNER_PASSWORD, OTHER_NEW_PASSWORD);

      await waitForQueued(2);
      slot.release();

      const responses = [await first, await second];

      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 400
      ]);

      const winner =
        responses[0]!.status === 200 ? NEW_PASSWORD : OTHER_NEW_PASSWORD;
      const loser = winner === NEW_PASSWORD ? OTHER_NEW_PASSWORD : NEW_PASSWORD;

      expect(await signIn(session.tenantId, winner)).not.toBeNull();
      expect(await signIn(session.tenantId, loser)).toBeNull();
    });

    test("the change takes the principal lock BEFORE it touches the identity row (the lock order of login)", async () => {
      if (!ready) return;

      const session = await bootstrapSession();
      const admin = getHandlerAdminSql();

      // A login completing for the same person holds the principal row.
      let releaseHolder!: () => void;
      const holderReleased = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let held!: () => void;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      const holder = admin.begin(async (tx) => {
        await tx`
        SELECT id FROM awcms_principals
        WHERE email_normalized = ${EMAIL} FOR NO KEY UPDATE
      `;
        held();
        await holderReleased;
      });

      await holding;

      const pending = change(session, OWNER_PASSWORD, NEW_PASSWORD);

      // The change has verified and hashed, and its second transaction is now
      // waiting for that row lock.
      await waitUntil(async () => {
        const waiting = (await admin`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND query LIKE '%awcms_principals%'
      `) as { n: number }[];

        return waiting[0]!.n > 0;
      }, 30_000);

      // The old order wrote the identity first, so this row would be locked here
      // (and a login holding the principal would deadlock with it).
      const probe = await admin
        .begin(async (tx) => {
          await tx`
          SELECT id FROM awcms_identities
          WHERE lower(login_identifier) = ${EMAIL} FOR UPDATE NOWAIT
        `;
          return "free" as const;
        })
        .catch(() => "locked" as const);

      expect(probe).toBe("free");

      releaseHolder();
      await holder;

      expect((await pending).status).toBe(200);
    });
  }
);
