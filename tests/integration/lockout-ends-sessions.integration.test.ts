/**
 * #1641 (S3 of #1531) — the failure that LOCKS a principal ends that person's
 * live sessions: stamped revoked and audited in the tenant the failure
 * happened in, and refused in every other tenant through the credential epoch.
 * Against real PostgreSQL, as the runtime role, including K concurrent
 * failures racing across the threshold.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import {
  afterAll,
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
  countLoginFailure,
  LOCKOUT_SESSIONS_ENDED_AUDIT_ACTION
} from "../../src/modules/identity-access/application/lockout-containment";
import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const MAX = 3;

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const EMAIL = "lockout@example.com";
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

function failIn(tenantId: string, principalId: string, identityId: string) {
  return withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    countLoginFailure(tx, {
      principalId,
      maxFailedAttempts: MAX,
      lockoutCandidateAt: new Date(Date.now() + 15 * 60_000),
      tenant: { tenantId, identityId, now: NOW }
    })
  );
}

async function lockoutAudits(tenantId: string) {
  return (await getAdminSql()`
    SELECT resource_id, severity, attributes FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND action = ${LOCKOUT_SESSIONS_ENDED_AUDIT_ACTION}
  `) as {
    resource_id: string;
    severity: string;
    attributes: Record<string, unknown>;
  }[];
}

suite("a login lockout ends the person's live sessions (#1641)", () => {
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

  test("failures below the threshold end nothing", async () => {
    const { principalId, a, b } = await seedSharedHuman();

    for (let i = 0; i < MAX - 1; i++) {
      expect(await failIn(TENANT_A, principalId, a.identityId)).toEqual({
        lockedOut: false,
        revokedCount: 0
      });
    }

    expect(await resolve(TENANT_A, a.tokenHash)).not.toBeNull();
    expect(await resolve(TENANT_B, b.tokenHash)).not.toBeNull();
    expect(await lockoutAudits(TENANT_A)).toHaveLength(0);
  });

  test("the locking failure revokes here, audits here, and refuses the other tenant", async () => {
    const { principalId, a, b } = await seedSharedHuman();

    expect(await resolve(TENANT_B, b.tokenHash)).not.toBeNull();

    let last = { lockedOut: false, revokedCount: 0 };
    for (let i = 0; i < MAX; i++) {
      last = await failIn(TENANT_A, principalId, a.identityId);
    }

    expect(last).toEqual({ lockedOut: true, revokedCount: 1 });
    expect(await resolve(TENANT_A, a.tokenHash)).toBeNull();
    expect(await resolve(TENANT_B, b.tokenHash)).toBeNull();

    const stamped = (await getAdminSql()`
      SELECT revoked_at FROM awcms_sessions WHERE token_hash = ${a.tokenHash}
    `) as { revoked_at: Date | null }[];
    expect(stamped[0]?.revoked_at).not.toBeNull();

    const audits = await lockoutAudits(TENANT_A);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      resource_id: a.identityId,
      severity: "warning"
    });
    expect(audits[0]!.attributes.revokedCount).toBe(1);
    expect(JSON.stringify(audits)).not.toContain(a.tokenHash);
    // No row was written into the other tenant's trail.
    expect(await lockoutAudits(TENANT_B)).toHaveLength(0);
  });

  test("K concurrent failures count K and at least one locks", async () => {
    const { principalId, a, b } = await seedSharedHuman();
    const K = 6;

    const results = await Promise.all(
      Array.from({ length: K }, () =>
        failIn(TENANT_A, principalId, a.identityId)
      )
    );

    const principal = (await getAdminSql()`
      SELECT failed_login_count, locked_until, credential_epoch
      FROM awcms_principals WHERE id = ${principalId}
    `) as {
      failed_login_count: number;
      locked_until: Date | null;
      credential_epoch: number;
    }[];

    // No lost increments: every parallel failure counted.
    expect(principal[0]!.failed_login_count).toBe(K);
    expect(principal[0]!.locked_until).not.toBeNull();
    // Every failure at or past the threshold locked, exactly the ones the
    // counter says did.
    const locking = results.filter((r) => r.lockedOut).length;
    expect(locking).toBe(K - MAX + 1);
    expect(principal[0]!.credential_epoch).toBe(locking);
    // The session was ended once; later locking failures found nothing left.
    expect(results.reduce((n, r) => n + r.revokedCount, 0)).toBe(1);

    expect(await resolve(TENANT_A, a.tokenHash)).toBeNull();
    expect(await resolve(TENANT_B, b.tokenHash)).toBeNull();
  });

  test("a session minted after the lock (the epoch's new value) is not refused by it", async () => {
    const { principalId, a } = await seedSharedHuman();

    for (let i = 0; i < MAX; i++) {
      await failIn(TENANT_A, principalId, a.identityId);
    }

    // Once the lock is cleared (reset, or a successful login after expiry), a
    // new session carries the current epoch and works.
    const fresh = await mintSession(TENANT_A, a.identityId);
    expect(await resolve(TENANT_A, fresh)).not.toBeNull();
  });
});
