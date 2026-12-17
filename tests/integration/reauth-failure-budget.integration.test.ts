/**
 * #1641, owner decision option A, against a real PostgreSQL as the runtime
 * role:
 * - the current-password check spends a per-SESSION budget; spending it ends
 *   the session and invalidates the person's sessions in every tenant, and the
 *   login counter is never written;
 * - a LOGIN lockout ends no session and sends one rate-limited notice.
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

import { hashPassword } from "../../src/lib/auth/password";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { resolveActiveSession } from "../../src/modules/identity-access/application/session-lookup";
import {
  REAUTH_BUDGET_EXHAUSTED_AUDIT_ACTION,
  REAUTH_FAILURE_BUDGET_ENV,
  currentPasswordWork,
  verifyCurrentPassword
} from "../../src/modules/identity-access/application/current-password";
import {
  countLoginFailure,
  LOCKOUT_NOTICE_AUDIT_ACTION
} from "../../src/modules/identity-access/application/lockout-containment";
import type { AuthNotificationPort } from "../../src/modules/_shared/ports/auth-notification-port";
import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const EMAIL = "budget@example.com";
const NOW = new Date("2026-08-22T12:00:00.000Z");

type Account = { identityId: string; tokenHash: string };

async function seedTenant(id: string, code: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants
      (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
    VALUES (${id}, ${code}, ${code}, ${code}, 'active', 'en', 'light')
    ON CONFLICT (id) DO NOTHING
  `;
}

/**
 * One human in one tenant, linked to a shared principal, holding one live
 * session — stamped with the principal's epoch exactly as `login.ts` and
 * `createSessionWithAssurance` do.
 */
async function seedMembership(
  tenantId: string,
  principalId: string
): Promise<Account> {
  const admin = getAdminSql();
  const profileId = crypto.randomUUID();
  const identityId = crypto.randomUUID();
  await admin`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name, status)
    VALUES (${profileId}, ${tenantId}, 'person', 'Shared Human', 'active')
  `;
  await admin`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status, principal_id)
    VALUES (
      ${identityId}, ${tenantId}, ${profileId}, ${EMAIL},
      ${await hashPassword("original-password")}, 'active', ${principalId}
    )
  `;
  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${crypto.randomUUID()}, ${tenantId}, ${identityId}, 'active')
  `;
  return { identityId, tokenHash: await mintSession(tenantId, identityId) };
}

/**
 * Mints a session the way production does — the epoch comes from the principal
 * BEHIND the identity, resolved at insert time, which is exactly what
 * `currentCredentialEpoch` emits at the two real INSERT sites. Copying the
 * subquery rather than passing a number is deliberate: a test that hard-codes
 * the epoch it expects cannot notice the fragment resolving to the wrong one.
 */
async function mintSession(
  tenantId: string,
  identityId: string
): Promise<string> {
  const tokenHash = crypto.randomUUID();

  await getAdminSql()`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, credential_epoch)
    VALUES (
      ${tenantId}, ${identityId}, ${tokenHash},
      ${new Date(NOW.getTime() + 3_600_000)},
      (SELECT COALESCE(p.credential_epoch, 0)
       FROM awcms_identities i
       LEFT JOIN awcms_principals p ON p.id = i.principal_id
       WHERE i.id = ${identityId} AND i.tenant_id = ${tenantId})
    )
  `;

  return tokenHash;
}

async function seedSharedHuman(): Promise<{
  principalId: string;
  a: Account;
  b: Account;
}> {
  const principalId = crypto.randomUUID();

  await getAdminSql()`
    INSERT INTO awcms_principals (id, email_normalized, password_hash)
    VALUES (${principalId}, ${EMAIL}, ${await hashPassword("original-password")})
  `;

  return {
    principalId,
    a: await seedMembership(TENANT_A, principalId),
    b: await seedMembership(TENANT_B, principalId)
  };
}

function resolve(tenantId: string, tokenHash: string) {
  return withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    resolveActiveSession(tx, tenantId, tokenHash, NOW)
  );
}

async function check(account: Account, password: string) {
  const input = {
    tenantId: TENANT_A,
    identityId: account.identityId,
    now: NOW,
    budget: { tokenHash: account.tokenHash }
  };
  // Issue #1962: the verify runs between two transactions.
  const first = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
    verifyCurrentPassword(tx, input)
  );

  if (first.outcome !== "verify_required") return first;

  const proof = await currentPasswordWork(password, first.credentialHash).run(
    undefined
  );

  return withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
    verifyCurrentPassword(tx, input, proof)
  );
}

async function loginCounter(principalId: string): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT failed_login_count FROM awcms_principals WHERE id = ${principalId}
  `) as { failed_login_count: number }[];
  return rows[0]!.failed_login_count;
}

async function auditRows(action: string) {
  return (await getAdminSql()`
    SELECT attributes FROM awcms_audit_events
    WHERE tenant_id = ${TENANT_A} AND action = ${action}
    ORDER BY created_at
  `) as { attributes: Record<string, unknown> }[];
}

function stubPort() {
  let sent = 0;
  const port: AuthNotificationPort = {
    enqueueAuthNotification: async () => {
      sent += 1;
      return { enqueued: true };
    },
    enqueueAuthAddressNotification: async () => ({ enqueued: false })
  };
  return { port, sent: () => sent };
}

function failLogin(
  principalId: string,
  identityId: string,
  port: AuthNotificationPort
) {
  return withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
    countLoginFailure(tx, {
      principalId,
      maxFailedAttempts: 3,
      lockoutCandidateAt: new Date(Date.now() + 15 * 60_000),
      tenant: {
        tenantId: TENANT_A,
        identityId,
        now: NOW,
        notifications: port,
        accountUrl: "https://app.example/admin/account"
      }
    })
  );
}

suite("current-password failure budget per session (#1641)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(TENANT_A, "tenant-a");
    await seedTenant(TENANT_B, "tenant-b");
  });

  afterEach(() => {
    delete process.env[REAUTH_FAILURE_BUDGET_ENV];
  });

  test("two wrong guesses are refused; the sessions live and the login counter stays 0", async () => {
    const { principalId, a, b } = await seedSharedHuman();

    expect((await check(a, "wrong")).outcome).toBe("invalid");
    expect((await check(a, "wrong")).outcome).toBe("invalid");
    expect(await resolve(TENANT_A, a.tokenHash)).not.toBeNull();
    expect(await resolve(TENANT_B, b.tokenHash)).not.toBeNull();
    expect(await loginCounter(principalId)).toBe(0);
  });

  test("the third ends this session and every session of the person, audited", async () => {
    const { principalId, a, b } = await seedSharedHuman();

    await check(a, "wrong");
    await check(a, "wrong");
    expect((await check(a, "wrong")).outcome).toBe("session_ended");

    expect(await resolve(TENANT_A, a.tokenHash)).toBeNull();
    expect(await resolve(TENANT_B, b.tokenHash)).toBeNull();
    expect(await loginCounter(principalId)).toBe(0);
    const rows = await auditRows(REAUTH_BUDGET_EXHAUSTED_AUDIT_ACTION);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attributes).toMatchObject({
      failedAttempts: 3,
      allTenantsInvalidated: true
    });
  });

  test("a correct password resets the budget", async () => {
    const { a } = await seedSharedHuman();

    await check(a, "wrong");
    await check(a, "wrong");
    expect((await check(a, "original-password")).outcome).toBe("ok");
    expect((await check(a, "wrong")).outcome).toBe("invalid");
    expect(await resolve(TENANT_A, a.tokenHash)).not.toBeNull();
  });

  test("each session has its own budget", async () => {
    const { a } = await seedSharedHuman();
    const other: Account = {
      identityId: a.identityId,
      tokenHash: await mintSession(TENANT_A, a.identityId)
    };

    await check(other, "wrong");
    await check(other, "wrong");
    expect((await check(a, "wrong")).outcome).toBe("invalid");
    expect(await resolve(TENANT_A, a.tokenHash)).not.toBeNull();
  });

  test("the budget is configurable", async () => {
    const { a } = await seedSharedHuman();

    process.env[REAUTH_FAILURE_BUDGET_ENV] = "1";
    expect((await check(a, "wrong")).outcome).toBe("session_ended");
  });

  test("parallel wrong guesses are all charged", async () => {
    const { a } = await seedSharedHuman();

    process.env[REAUTH_FAILURE_BUDGET_ENV] = "10";
    await Promise.all(Array.from({ length: 4 }, () => check(a, "wrong")));
    const rows = (await getAdminSql()`
      SELECT reauth_failed_count FROM awcms_sessions WHERE token_hash = ${a.tokenHash}
    `) as { reauth_failed_count: number }[];
    expect(rows[0]!.reauth_failed_count).toBe(4);
  });
});

suite("a login lockout ends no session and notifies (#1641 option A)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(TENANT_A, "tenant-a");
    await seedTenant(TENANT_B, "tenant-b");
  });

  test("the lock leaves every session alive and sends one notice", async () => {
    const { principalId, a, b } = await seedSharedHuman();
    const { port, sent } = stubPort();

    let locked = false;
    for (let i = 0; i < 3; i++) {
      locked = (await failLogin(principalId, a.identityId, port)).lockedOut;
    }

    expect(locked).toBe(true);
    expect(await resolve(TENANT_A, a.tokenHash)).not.toBeNull();
    expect(await resolve(TENANT_B, b.tokenHash)).not.toBeNull();
    expect(sent()).toBe(1);
    const rows = await auditRows(LOCKOUT_NOTICE_AUDIT_ACTION);
    expect(rows.map((r) => r.attributes.outcome)).toEqual(["enqueued"]);
  });

  test("further locks within the hour are rate-limited, and still audited", async () => {
    const { principalId, a } = await seedSharedHuman();
    const { port, sent } = stubPort();

    for (let i = 0; i < 5; i++)
      await failLogin(principalId, a.identityId, port);

    expect(sent()).toBe(1);
    const outcomes = (await auditRows(LOCKOUT_NOTICE_AUDIT_ACTION)).map(
      (r) => r.attributes.outcome
    );
    expect(outcomes).toEqual(["enqueued", "rate_limited", "rate_limited"]);
  });

  test("concurrent locks send one notice", async () => {
    const { principalId, a } = await seedSharedHuman();
    const { port, sent } = stubPort();

    await failLogin(principalId, a.identityId, port);
    await failLogin(principalId, a.identityId, port);
    await Promise.all(
      Array.from({ length: 4 }, () =>
        failLogin(principalId, a.identityId, port)
      )
    );

    expect(sent()).toBe(1);
  });
});
