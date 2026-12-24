/**
 * Issue #1962 — argon2id runs OUTSIDE the login and password-reset
 * transactions, under the `auth_hash` gate, and the split does not open a
 * time-of-check/time-of-use hole.
 *
 * The verify used to run inside one transaction that read the account and
 * wrote the outcome, so nothing could change in between except through the
 * same READ COMMITTED window every other request had. Now the route reads in
 * one transaction (phase 1), verifies with no transaction open (phase 2) and
 * writes in a second transaction (phase 3). Each test below PAUSES a real
 * request between phase 1 and phase 3 — by holding the only hashing slot, or
 * by holding the verify itself — changes the account underneath it, lets it
 * finish, and asserts what PostgreSQL ends up holding.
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
import { POST as passwordReset } from "../../src/pages/api/v1/auth/password/reset";
import { PASSWORD_HASH_OPTIONS } from "../../src/lib/auth/password";
import {
  acquirePasswordHashSlot,
  getPasswordHashGateSaturation,
  resetPasswordHashGateForTests,
  type PasswordHashSlot
} from "../../src/lib/auth/password-hash-gate";
import { hashResetToken } from "../../src/lib/auth/reset-token";
import { getWorkClassSaturation } from "../../src/lib/database/work-class";

// Built at runtime: GitGuardian scans every committed literal.
const RUN_SECRET = randomBytes(12).toString("hex");
const OWNER_PASSWORD = `${RUN_SECRET}-Own1!`;
const NEW_PASSWORD = `${RUN_SECRET}-New2!`;
const OTHER_NEW_PASSWORD = `${RUN_SECRET}-Oth3!`;
const WRONG_PASSWORD = `${RUN_SECRET}-Bad4!`;
const RESET_TOKEN_WHILE_BUSY = `${RUN_SECRET}-tok5`;
const LOGIN_IDENTIFIER = "owner@example.com";
const EMAIL = LOGIN_IDENTIFIER.trim().toLowerCase();

let ready = false;
const suite = integrationEnabled ? describe : describe.skip;

async function bootstrapTenant(): Promise<string> {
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

  return setup.body.data.tenantId;
}

function login(
  tenantId: string | null,
  password: string,
  loginIdentifier = LOGIN_IDENTIFIER
) {
  return invoke<{ error?: { code: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      ...(tenantId ? { "x-awcms-tenant-id": tenantId } : {})
    },
    body: { loginIdentifier, password },
    cookies: createCookieJar()
  });
}

function reset(tenantId: string, token: string, newPassword = NEW_PASSWORD) {
  return invoke<{ error?: { code: string } }>(passwordReset, {
    method: "POST",
    path: "/api/v1/auth/password/reset",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { token, newPassword }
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

/**
 * Takes the only hashing slot, so the next request stops after phase 1 and
 * waits in the gate's queue — with, if #1962 holds, no transaction open.
 */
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

async function principalRow(): Promise<{
  failed_login_count: number;
  locked_until: Date | null;
  password_hash: string | null;
  selection_token_hash: string | null;
}> {
  const rows = (await getHandlerAdminSql()`
    SELECT failed_login_count, locked_until, password_hash, selection_token_hash
    FROM awcms_principals WHERE email_normalized = ${EMAIL}
  `) as {
    failed_login_count: number;
    locked_until: Date | null;
    password_hash: string | null;
    selection_token_hash: string | null;
  }[];

  return rows[0]!;
}

async function sessionCount(tenantId: string): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_sessions
    WHERE tenant_id = ${tenantId} AND revoked_at IS NULL
  `) as { n: number }[];

  return rows[0]!.n;
}

async function auditCount(tenantId: string, action: string): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND action = ${action}
  `) as { n: number }[];

  return rows[0]!.n;
}

/**
 * Fixture hashing goes straight to `Bun.password`, NOT through the gate: the
 * tests below hold the gate's only slot on purpose, and a fixture queued
 * behind it would wait for itself.
 */
function fixtureHash(password: string): Promise<string> {
  return Bun.password.hash(password, PASSWORD_HASH_OPTIONS);
}

/** Replaces the live credential the way a reset or change in another tenant would. */
async function replaceCredential(password: string): Promise<void> {
  const hash = await fixtureHash(password);

  await getHandlerAdminSql()`
    UPDATE awcms_principals
    SET password_hash = ${hash}, credential_epoch = credential_epoch + 1
    WHERE email_normalized = ${EMAIL}
  `;
  await getHandlerAdminSql()`
    UPDATE awcms_identities SET password_hash = ${hash}
    WHERE lower(login_identifier) = ${EMAIL}
  `;
}

async function issueResetToken(tenantId: string, raw: string): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_password_reset_tokens (tenant_id, identity_id, token_hash, expires_at)
    SELECT ${tenantId}, id, ${hashResetToken(raw)}, now() + interval '30 minutes'
    FROM awcms_identities
    WHERE tenant_id = ${tenantId} AND login_identifier = ${LOGIN_IDENTIFIER}
  `;
}

/** A token that expires `ttlMs` from now, so a test can let it lapse mid-request. */
async function issueShortResetToken(
  tenantId: string,
  raw: string,
  ttlMs: number
): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_password_reset_tokens (tenant_id, identity_id, token_hash, expires_at)
    SELECT ${tenantId}, id, ${hashResetToken(raw)}, now() + ${ttlMs} * interval '1 millisecond'
    FROM awcms_identities
    WHERE tenant_id = ${tenantId} AND login_identifier = ${LOGIN_IDENTIFIER}
  `;
}

/**
 * Pads every verify by `ms` so a burst of requests reaches its write phase at
 * about the same moment; returns the restore function.
 */
function slowVerify(ms: number): () => void {
  const originalVerify = Bun.password.verify;

  (Bun.password as { verify: typeof Bun.password.verify }).verify = async (
    ...args
  ) => {
    await Bun.sleep(ms);
    return originalVerify(...args);
  };

  return () => {
    (Bun.password as { verify: typeof Bun.password.verify }).verify =
      originalVerify;
  };
}

suite("argon2id outside the login and reset transactions (Issue #1962)", () => {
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

  test("while the verify runs, the login holds no interactive slot and no open transaction", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const originalVerify = Bun.password.verify;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;

    // Holds the verify itself, so the check below sees the moment argon2id
    // is running — the moment the old code held a transaction through.
    (Bun.password as { verify: typeof Bun.password.verify }).verify = async (
      ...args
    ) => {
      entered = true;
      await held;
      return originalVerify(...args);
    };

    try {
      const pending = login(tenantId, OWNER_PASSWORD);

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

  test("16 parallel logins with a slow verify never fill the interactive class", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const originalVerify = Bun.password.verify;
    const originalMaxAttempts = process.env.AUTH_LOGIN_MAX_ATTEMPTS;
    let peak = 0;
    let saturatedMs = 0;
    let slotMs = 0;
    let sampling = true;

    resetPasswordHashGateForTests({
      maxConcurrency: 4,
      maxQueueDepth: 32,
      queueTimeoutMs: 30_000
    });

    (Bun.password as { verify: typeof Bun.password.verify }).verify = async (
      ...args
    ) => {
      await Bun.sleep(150);
      return originalVerify(...args);
    };

    // Integrates the interactive class's occupancy over time: `slotMs` is
    // slot-milliseconds held, `saturatedMs` the time all 8 were taken.
    const sampler = (async () => {
      let last = performance.now();

      while (sampling) {
        await Bun.sleep(1);
        const now = performance.now();
        const active = interactiveActive();

        peak = Math.max(peak, active);
        slotMs += active * (now - last);
        if (active >= 8) saturatedMs += now - last;
        last = now;
      }
    })();

    // Five failures in a row lock the account, and then the correct passwords
    // are refused too (Issue #2285). The wrong ones go first, so that losing
    // this line fails the test every time and not only now and then.
    process.env.AUTH_LOGIN_MAX_ATTEMPTS = "100";

    try {
      const responses = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          login(tenantId, i < 8 ? WRONG_PASSWORD : OWNER_PASSWORD)
        )
      );

      for (const [i, response] of responses.entries()) {
        expect(response.status).toBe(i < 8 ? 401 : 200);
      }
    } finally {
      sampling = false;
      await sampler;
      (Bun.password as { verify: typeof Bun.password.verify }).verify =
        originalVerify;
      if (originalMaxAttempts === undefined) {
        delete process.env.AUTH_LOGIN_MAX_ATTEMPTS;
      } else {
        process.env.AUTH_LOGIN_MAX_ATTEMPTS = originalMaxAttempts;
      }
    }

    // Before #1962 each of the 16 held a slot for its whole 150 ms verify:
    // at least 16 x 150 = 2400 slot-ms, with the class saturated for about
    // 300 ms. Now a login holds a slot only for its two short transactions.
    console.info(
      `interactive class during 16 parallel logins: peak=${peak} slotMs=${Math.round(slotMs)} saturatedMs=${Math.round(saturatedMs)}`
    );
    expect(slotMs).toBeLessThan(16 * 150 * 0.5);
    expect(saturatedMs).toBeLessThan(150);
  });

  test("a credential replaced between the read and the write refuses the old password and counts it", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();

    // One ordinary login first, so the credential is promoted onto the
    // principal (the live credential since ADR-0086).
    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(200);
    expect(await sessionCount(tenantId)).toBe(1);

    const slot = await pauseHashing();
    const pending = login(tenantId, OWNER_PASSWORD);

    await waitForQueued(1);
    await replaceCredential(NEW_PASSWORD);
    slot.release();

    const response = await pending;

    expect(response.status).toBe(401);
    expect(response.body.error?.code).toBe("AUTH_INVALID_CREDENTIALS");
    expect(await sessionCount(tenantId)).toBe(1);
    expect((await principalRow()).failed_login_count).toBe(1);

    // And the new credential works, so the refusal was about staleness.
    expect((await login(tenantId, NEW_PASSWORD)).status).toBe(200);
  });

  test("an unpromoted identity credential replaced in between is refused the same way", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();

    expect((await principalRow()).password_hash).toBeNull();

    const slot = await pauseHashing();
    const pending = login(tenantId, OWNER_PASSWORD);

    await waitForQueued(1);
    await getHandlerAdminSql()`
      UPDATE awcms_identities SET password_hash = ${await fixtureHash(NEW_PASSWORD)}
      WHERE tenant_id = ${tenantId} AND login_identifier = ${LOGIN_IDENTIFIER}
    `;
    slot.release();

    expect((await pending).status).toBe(401);
    expect(await sessionCount(tenantId)).toBe(0);
    // Not promoted by a login that did not succeed.
    expect((await principalRow()).password_hash).toBeNull();
  });

  test("a lockout that lands in between refuses even the correct password", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const slot = await pauseHashing();
    const pending = login(tenantId, OWNER_PASSWORD);

    await waitForQueued(1);
    await getHandlerAdminSql()`
      UPDATE awcms_principals
      SET failed_login_count = 5, locked_until = now() + interval '15 minutes'
      WHERE email_normalized = ${EMAIL}
    `;
    slot.release();

    const response = await pending;

    expect(response.status).toBe(401);
    expect(response.body.error?.code).toBe("AUTH_INVALID_CREDENTIALS");
    expect(await sessionCount(tenantId)).toBe(0);
    // A correct password does not clear a lock it was refused by.
    expect((await principalRow()).locked_until).not.toBeNull();
  });

  test("an identity or membership deactivated in between gets no session", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();

    for (const deactivate of [
      () => getHandlerAdminSql()`
        UPDATE awcms_identities SET status = 'inactive'
        WHERE tenant_id = ${tenantId} AND login_identifier = ${LOGIN_IDENTIFIER}
      `,
      () => getHandlerAdminSql()`
        UPDATE awcms_tenant_users SET status = 'inactive'
        WHERE tenant_id = ${tenantId}
      `
    ]) {
      await getHandlerAdminSql()`
        UPDATE awcms_identities SET status = 'active' WHERE tenant_id = ${tenantId}
      `;
      await getHandlerAdminSql()`
        UPDATE awcms_tenant_users SET status = 'active' WHERE tenant_id = ${tenantId}
      `;

      const slot = await pauseHashing();
      const pending = login(tenantId, OWNER_PASSWORD);

      await waitForQueued(1);
      await deactivate();
      slot.release();

      expect((await pending).status).toBe(401);
      expect(await sessionCount(tenantId)).toBe(0);
    }
  });

  test("an MFA factor enrolled in between turns the session into a challenge", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const slot = await pauseHashing();
    const pending = login(tenantId, OWNER_PASSWORD);

    await waitForQueued(1);
    await getHandlerAdminSql()`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, factor_type, secret_ciphertext, status, last_used_step,
         activated_at)
      SELECT id, 'totp', 'ciphertext-not-read', 'active', -1, now()
      FROM awcms_principals WHERE email_normalized = ${EMAIL}
    `;
    slot.release();

    const response = await pending;

    // The write phase reads the factor state itself, so the second factor
    // enrolled while the verify ran is still demanded: no session.
    expect(response.status).toBe(401);
    expect(response.body.error?.code).toBe("MFA_REQUIRED");
    expect(await sessionCount(tenantId)).toBe(0);
  });

  // Lockout under a race. The threshold is `DEFAULT_MAX_FAILED_ATTEMPTS` (5).
  test("parallel wrong guesses lock the account at exactly the threshold, and the correct password is then refused", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const restore = slowVerify(100);

    resetPasswordHashGateForTests({
      maxConcurrency: 12,
      maxQueueDepth: 32,
      queueTimeoutMs: 30_000
    });

    try {
      // All twelve verify at once and reach their write phase together, so the
      // principal row lock is genuinely contended.
      const guesses = await Promise.all(
        Array.from({ length: 12 }, () => login(tenantId, WRONG_PASSWORD))
      );

      for (const response of guesses) expect(response.status).toBe(401);

      const row = await principalRow();

      expect(row.locked_until).not.toBeNull();
      // Counted once per guess up to the lock and not past it: the guesses
      // that found the account locked were refused without counting.
      expect(row.failed_login_count).toBe(5);

      const correct = await login(tenantId, OWNER_PASSWORD);

      expect(correct.status).toBe(401);
      expect(await sessionCount(tenantId)).toBe(0);
    } finally {
      restore();
    }
  });

  test("a correct password that is processed after the lock lands gets no session", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const restore = slowVerify(60);

    // One hash at a time and FIFO, so the order of the write phases is the
    // order the requests entered the gate: eight wrong guesses, then the
    // correct password last.
    resetPasswordHashGateForTests({
      maxConcurrency: 1,
      maxQueueDepth: 32,
      queueTimeoutMs: 30_000
    });

    try {
      const guesses = Array.from({ length: 8 }, () =>
        login(tenantId, WRONG_PASSWORD)
      );

      await waitUntil(() => {
        const gate = getPasswordHashGateSaturation();

        return gate.active + gate.queued === 8;
      });

      const correct = login(tenantId, OWNER_PASSWORD);
      const responses = await Promise.all([...guesses, correct]);

      for (const response of responses) expect(response.status).toBe(401);

      expect(await sessionCount(tenantId)).toBe(0);

      const row = await principalRow();

      expect(row.locked_until).not.toBeNull();
      expect(row.failed_login_count).toBe(5);
    } finally {
      restore();
    }
  });

  test("a saturated gate answers 503 AUTH_BUSY alike for a known and an unknown identifier, and records no failure", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();

    resetPasswordHashGateForTests({ maxConcurrency: 1, maxQueueDepth: 0 });
    const slot = await acquirePasswordHashSlot();

    try {
      const known = await login(tenantId, WRONG_PASSWORD);
      const unknown = await login(
        tenantId,
        WRONG_PASSWORD,
        "nobody@example.com"
      );

      for (const response of [known, unknown]) {
        expect(response.status).toBe(503);
        expect(response.response.headers.get("retry-after")).toBe("2");
        expect(response.body.error?.code).toBe("AUTH_BUSY");
      }
      expect(JSON.stringify(known.body)).toBe(JSON.stringify(unknown.body));

      // Nothing was verified, so nothing is counted or audited as a failure.
      expect((await principalRow()).failed_login_count).toBe(0);
      expect(await auditCount(tenantId, "login_failed")).toBe(0);

      // A live reset link meets the same gate after its read phase, and the
      // link is not spent by a refusal.
      await issueResetToken(tenantId, RESET_TOKEN_WHILE_BUSY);
      const busyReset = await reset(tenantId, RESET_TOKEN_WHILE_BUSY);
      expect(busyReset.status).toBe(503);
      expect(busyReset.body.error?.code).toBe("AUTH_BUSY");

      const unspent = (await getHandlerAdminSql()`
        SELECT used_at FROM awcms_password_reset_tokens
        WHERE token_hash = ${hashResetToken(RESET_TOKEN_WHILE_BUSY)}
      `) as { used_at: Date | null }[];
      expect(unspent[0]!.used_at).toBeNull();
    } finally {
      slot.release();
    }
  });

  test("tenantless: a credential replaced in between issues no selection token", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();

    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(200);

    const slot = await pauseHashing();
    const pending = login(null, OWNER_PASSWORD);

    await waitForQueued(1);
    await replaceCredential(NEW_PASSWORD);
    slot.release();

    expect((await pending).status).toBe(401);

    const row = await principalRow();
    expect(row.selection_token_hash).toBeNull();
    expect(row.failed_login_count).toBe(1);

    expect((await login(null, NEW_PASSWORD)).status).toBe(409);
  });

  test("reset: a link spent while the new password was being hashed is refused and changes nothing", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const raw = `${RUN_SECRET}-reset-token-spent-in-between`;

    await issueResetToken(tenantId, raw);

    const slot = await pauseHashing();
    const pending = reset(tenantId, raw);

    await waitForQueued(1);
    await getHandlerAdminSql()`
      UPDATE awcms_password_reset_tokens SET used_at = now()
      WHERE token_hash = ${hashResetToken(raw)}
    `;
    slot.release();

    const response = await pending;

    expect(response.status).toBe(400);
    expect(response.body.error?.code).toBe("PASSWORD_RESET_INVALID");
    expect(await auditCount(tenantId, "password_reset_failed")).toBe(1);
    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(200);
  });

  test("reset: an identity deactivated in between is refused as not_found", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const raw = `${RUN_SECRET}-reset-token-deactivated-in-between`;

    await issueResetToken(tenantId, raw);

    const slot = await pauseHashing();
    const pending = reset(tenantId, raw);

    await waitForQueued(1);
    await getHandlerAdminSql()`
      UPDATE awcms_identities SET status = 'inactive' WHERE tenant_id = ${tenantId}
    `;
    slot.release();

    expect((await pending).status).toBe(400);

    const reasons = (await getHandlerAdminSql()`
      SELECT attributes->>'reason' AS reason FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'password_reset_failed'
    `) as { reason: string }[];
    expect(reasons.map((r) => r.reason)).toEqual(["not_found"]);
  });

  test("reset: a new request that rotates the token between the phases leaves the old link dead and the new one usable", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const stale = `${RUN_SECRET}-reset-token-rotated-away`;
    const fresh = `${RUN_SECRET}-reset-token-rotated-in`;

    await issueResetToken(tenantId, stale);

    const slot = await pauseHashing();
    const pending = reset(tenantId, stale);

    await waitForQueued(1);
    // What `requestPasswordReset` does for a second "forgot password": it
    // supersedes every outstanding link, then issues a new one.
    await getHandlerAdminSql()`
      UPDATE awcms_password_reset_tokens SET used_at = now()
      WHERE tenant_id = ${tenantId} AND used_at IS NULL
    `;
    await issueResetToken(tenantId, fresh);
    slot.release();

    const response = await pending;

    expect(response.status).toBe(400);
    expect(response.body.error?.code).toBe("PASSWORD_RESET_INVALID");
    // The superseded link wrote nothing: the old password still works, and
    // the new link was not touched by it.
    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(200);

    const rows = (await getHandlerAdminSql()`
      SELECT used_at FROM awcms_password_reset_tokens
      WHERE token_hash = ${hashResetToken(fresh)}
    `) as { used_at: Date | null }[];
    expect(rows[0]!.used_at).toBeNull();

    expect((await reset(tenantId, fresh)).status).toBe(200);
    expect((await login(tenantId, NEW_PASSWORD)).status).toBe(200);
  });

  test("reset: a link that expires between the phases is refused (the clock is read again in the write phase)", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const raw = `${RUN_SECRET}-reset-token-expiring`;

    await issueShortResetToken(tenantId, raw, 4000);

    const slot = await pauseHashing();
    const pending = reset(tenantId, raw);

    // Queued means phase 1 found the link live.
    await waitForQueued(1);
    await Bun.sleep(4200);
    slot.release();

    const response = await pending;

    expect(response.status).toBe(400);
    expect(response.body.error?.code).toBe("PASSWORD_RESET_INVALID");

    const reasons = (await getHandlerAdminSql()`
      SELECT attributes->>'reason' AS reason FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'password_reset_failed'
    `) as { reason: string }[];
    expect(reasons.map((r) => r.reason)).toEqual(["expired"]);
    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(200);
  });

  test("reset: two redemptions of one link race, exactly one wins", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();
    const raw = `${RUN_SECRET}-reset-token-raced`;

    await issueResetToken(tenantId, raw);

    const [a, b] = await Promise.all([
      reset(tenantId, raw, NEW_PASSWORD),
      reset(tenantId, raw, OTHER_NEW_PASSWORD)
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await auditCount(tenantId, "password_reset_completed")).toBe(1);

    const winner = a.status === 200 ? NEW_PASSWORD : OTHER_NEW_PASSWORD;
    expect((await login(tenantId, winner)).status).toBe(200);
  });

  test("reset: the happy path still replaces the credential and ends sessions", async () => {
    if (!ready) return;

    const tenantId = await bootstrapTenant();

    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(200);
    expect(await sessionCount(tenantId)).toBe(1);

    const raw = `${RUN_SECRET}-reset-token-happy`;
    await issueResetToken(tenantId, raw);

    expect((await reset(tenantId, raw)).status).toBe(200);
    expect(await sessionCount(tenantId)).toBe(0);
    expect((await login(tenantId, OWNER_PASSWORD)).status).toBe(401);
    expect((await login(tenantId, NEW_PASSWORD)).status).toBe(200);
  });
});
