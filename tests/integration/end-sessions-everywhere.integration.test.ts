/**
 * #1644 (S6 of #1531) — "end all my sessions in every tenant", against a real
 * PostgreSQL: through the route as the runtime role, the sql/485 function's
 * binding to the caller, the per-tenant audit rows, and the readiness pins
 * with the mutations they exist to catch.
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

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { resolveActiveSession } from "../../src/modules/identity-access/application/session-lookup";
import {
  ENDED_EVERYWHERE_AUDIT_ACTION,
  endOwnSessionsEverywhere,
  resolveEverywhereCaller
} from "../../src/modules/identity-access/application/end-sessions-everywhere";
import { pinSessionContainment } from "../../scripts/lib/session-containment-readiness";

const TENANT_A = "c6666666-6666-4666-8666-666666666666";
const TENANT_B = "c7777777-7777-4777-8777-777777777777";

const CURRENT = "everywhere-current";
const OTHER_A = "everywhere-other-a";
const OTHER_B = "everywhere-other-b";
const STRANGER_B = "everywhere-stranger-b";

const ids: Record<string, string> = {};

async function seedTenant(id: string, code: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${id}, ${code}, ${code})
  `;
}

async function seedMember(
  tenantId: string,
  principalId: string,
  email: string
): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'Member')
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash, principal_id)
    VALUES (${tenantId}, ${profile[0]!.id}, ${email}, 'x', ${principalId})
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
  `;

  return identity[0]!.id;
}

async function mint(tenantId: string, identityId: string, token: string) {
  await getAdminSql()`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at, credential_epoch)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(token)}, now() + interval '8 hours', 0)
  `;
}

async function seed(): Promise<void> {
  await seedTenant(TENANT_A, "everywhere-a");
  await seedTenant(TENANT_B, "everywhere-b");

  const admin = getAdminSql();
  const person = crypto.randomUUID();
  const stranger = crypto.randomUUID();

  await admin`
    INSERT INTO awcms_principals (id, email_normalized)
    VALUES (${person}, 'person@example.test'), (${stranger}, 'stranger@example.test')
  `;

  ids.personA = await seedMember(TENANT_A, person, "person@example.test");
  ids.personB = await seedMember(TENANT_B, person, "person@example.test");
  ids.strangerB = await seedMember(TENANT_B, stranger, "stranger@example.test");

  await mint(TENANT_A, ids.personA, CURRENT);
  await mint(TENANT_A, ids.personA, OTHER_A);
  await mint(TENANT_B, ids.personB, OTHER_B);
  await mint(TENANT_B, ids.strangerB, STRANGER_B);
}

function live(tenantId: string, token: string) {
  return withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    resolveActiveSession(tx, tenantId, hashSessionToken(token), new Date())
  );
}

/** What the route does after its refusals: resolve, then end, as the runtime role. */
function endFromA(token = CURRENT) {
  return withTenantOrThrow(getRuntimeSql(), TENANT_A, async (tx) => {
    const now = new Date();
    const tokenHash = hashSessionToken(token);
    const caller = await resolveEverywhereCaller(tx, TENANT_A, tokenHash, now);

    if (!caller) return null;

    return endOwnSessionsEverywhere(tx, {
      tenantId: TENANT_A,
      tokenHash,
      caller,
      now
    });
  });
}

async function audits(tenantId: string) {
  return (await getAdminSql()`
    SELECT actor_tenant_user_id, resource_id, attributes
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND action = ${ENDED_EVERYWHERE_AUDIT_ACTION}
  `) as {
    actor_tenant_user_id: string | null;
    resource_id: string;
    attributes: Record<string, unknown>;
  }[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("end all my sessions in every tenant", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seed();
  });

  test("ends the person's other sessions in both tenants, keeps this one, spares a stranger", async () => {
    for (const [tenant, token] of [
      [TENANT_A, CURRENT],
      [TENANT_A, OTHER_A],
      [TENANT_B, OTHER_B],
      [TENANT_B, STRANGER_B]
    ] as const) {
      expect(await live(tenant, token)).not.toBeNull();
    }

    const result = await endFromA();

    // One count, nothing else: no tenant id or name reaches the caller.
    expect(result).toEqual({ revokedCount: 2 });

    expect(await live(TENANT_A, CURRENT)).not.toBeNull();
    expect(await live(TENANT_A, OTHER_A)).toBeNull();
    expect(await live(TENANT_B, OTHER_B)).toBeNull();
    expect(await live(TENANT_B, STRANGER_B)).not.toBeNull();
  });

  test("one audit row per tenant, in that tenant, counts only", async () => {
    await endFromA();

    const a = await audits(TENANT_A);
    const b = await audits(TENANT_B);

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]).toMatchObject({ resource_id: ids.personA });
    expect(a[0]!.attributes).toEqual({ revokedCount: 1, initiatedHere: true });
    expect(b[0]).toMatchObject({ resource_id: ids.personB });
    expect(b[0]!.attributes).toEqual({ revokedCount: 1, initiatedHere: false });
    // Tenant B's trail does not learn where the request came from.
    expect(JSON.stringify(b)).not.toContain(TENANT_A);
    expect(b[0]!.actor_tenant_user_id).not.toBeNull();
  });

  test("the person's credential epoch advances and only the calling session is re-stamped", async () => {
    const before = (await getAdminSql()`
      SELECT p.credential_epoch FROM awcms_principals p
      JOIN awcms_identities i ON i.principal_id = p.id
      WHERE i.id = ${ids.personA}
    `) as { credential_epoch: number }[];

    await endFromA();

    const after = (await getAdminSql()`
      SELECT p.credential_epoch FROM awcms_principals p
      JOIN awcms_identities i ON i.principal_id = p.id
      WHERE i.id = ${ids.personA}
    `) as { credential_epoch: number }[];
    const stamps = (await getAdminSql()`
      SELECT token_hash, credential_epoch FROM awcms_sessions
      WHERE identity_id IN (${ids.personA}, ${ids.personB})
    `) as { token_hash: string; credential_epoch: number }[];

    expect(after[0]!.credential_epoch).toBe(before[0]!.credential_epoch + 1);
    for (const row of stamps) {
      expect(row.credential_epoch).toBe(
        row.token_hash === hashSessionToken(CURRENT)
          ? after[0]!.credential_epoch
          : before[0]!.credential_epoch
      );
    }
  });

  test("a pending tenant-selection token is cleared", async () => {
    await getAdminSql()`
      UPDATE awcms_principals p
      SET selection_token_hash = 'pending-selection',
          selection_token_expires_at = now() + interval '2 minutes'
      FROM awcms_identities i
      WHERE i.id = ${ids.personA} AND p.id = i.principal_id
    `;

    await endFromA();

    const rows = (await getAdminSql()`
      SELECT p.selection_token_hash FROM awcms_principals p
      JOIN awcms_identities i ON i.principal_id = p.id
      WHERE i.id = ${ids.personA}
    `) as { selection_token_hash: string | null }[];

    expect(rows[0]!.selection_token_hash).toBeNull();
  });

  test("the function refuses a session behind its principal's credential epoch", async () => {
    await getAdminSql()`
      UPDATE awcms_principals p SET credential_epoch = credential_epoch + 1
      FROM awcms_identities i
      WHERE i.id = ${ids.personA} AND p.id = i.principal_id
    `;

    const counts = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT_A,
      async (tx) => {
        const rows = (await tx`
        SELECT tenant_count, revoked_count
        FROM awcms_end_own_sessions_everywhere(${hashSessionToken(CURRENT)}, NULL)
      `) as { tenant_count: number; revoked_count: number }[];
        return rows[0]!;
      }
    );

    expect(counts).toEqual({ tenant_count: 0, revoked_count: 0 });
    expect(await audits(TENANT_B)).toHaveLength(0);
  });

  test("a session of another tenant does not resolve as a caller here", async () => {
    expect(await endFromA(STRANGER_B)).toBeNull();
    expect(await live(TENANT_B, STRANGER_B)).not.toBeNull();
  });

  test("the function is bound to the caller: a token of another tenant ends nothing", async () => {
    const counts = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT_A,
      async (tx) => {
        const rows = (await tx`
        SELECT tenant_count, revoked_count
        FROM awcms_end_own_sessions_everywhere(${hashSessionToken(STRANGER_B)}, NULL)
      `) as { tenant_count: number; revoked_count: number }[];
        const setting = (await tx`
        SELECT current_setting('app.current_tenant_id') AS t
      `) as { t: string }[];

        return { ...rows[0]!, setting: setting[0]!.t };
      }
    );

    expect(counts).toEqual({
      tenant_count: 0,
      revoked_count: 0,
      setting: TENANT_A
    });
    expect(await live(TENANT_B, STRANGER_B)).not.toBeNull();
  });

  test("the caller's tenant context is restored after the function crossed tenants", async () => {
    const setting = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT_A,
      async (tx) => {
        await tx`
        SELECT * FROM awcms_end_own_sessions_everywhere(${hashSessionToken(CURRENT)}, NULL)
      `;
        const rows = (await tx`
        SELECT current_setting('app.current_tenant_id') AS t
      `) as { t: string }[];
        return rows[0]!.t;
      }
    );

    expect(setting).toBe(TENANT_A);
  });
});

suite("readiness pins on sql/485", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  async function findingsAfter(mutation: string): Promise<string[]> {
    let findings: string[] = [];

    await getAdminSql()
      .begin(async (tx) => {
        await tx.unsafe(mutation);
        findings = await pinSessionContainment(tx as unknown as Bun.SQL);
        throw new Error("rollback");
      })
      .catch((error: Error) => {
        if (error.message !== "rollback") throw error;
      });

    return findings;
  }

  test("the migrated database passes", async () => {
    expect(await pinSessionContainment(getAdminSql())).toEqual([]);
  });

  test.each([
    [
      "a widened body",
      `CREATE OR REPLACE FUNCTION awcms_end_own_sessions_everywhere(p_token_hash text, p_correlation_id text)
       RETURNS TABLE (tenant_count integer, revoked_count integer)
       LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
       AS $f$ BEGIN RETURN QUERY SELECT 0, 0; END; $f$`,
      "body differs"
    ],
    [
      "EXECUTE for PUBLIC",
      "GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text) TO PUBLIC",
      "PUBLIC"
    ],
    [
      "a second executor",
      "GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text) TO awcms_worker",
      "executable by"
    ],
    [
      "an extra column grant",
      "GRANT SELECT (login_identifier) ON awcms_identities TO awcms_session_containment",
      "over-granted"
    ],
    [
      "a table-level grant",
      "GRANT UPDATE ON awcms_sessions TO awcms_session_containment",
      "TABLE-level"
    ],
    [
      "a lost search_path",
      "ALTER FUNCTION awcms_end_own_sessions_everywhere(text, text) RESET search_path",
      "search_path"
    ],
    [
      "LOGIN on the owner",
      "ALTER ROLE awcms_session_containment LOGIN",
      "NOLOGIN"
    ]
  ])("%s is caught", async (_label, mutation, expected) => {
    const findings = await findingsAfter(mutation);

    expect(findings.join("; ")).toContain(expected);
  });
});
