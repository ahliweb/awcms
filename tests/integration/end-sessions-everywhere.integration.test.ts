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
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resolveActiveSession } from "../../src/modules/identity-access/application/session-lookup";
import {
  ENDED_EVERYWHERE_AUDIT_ACTION,
  endOwnSessionsEverywhere,
  resolveEverywhereCaller
} from "../../src/modules/identity-access/application/end-sessions-everywhere";
import {
  pinSessionContainment,
  SESSION_CONTAINMENT_FUNCTION
} from "../../scripts/lib/session-containment-readiness";

const TENANT_A = "c6666666-6666-4666-8666-666666666666";
const TENANT_B = "c7777777-7777-4777-8777-777777777777";

const CURRENT = generateSessionToken();
const OTHER_A = generateSessionToken();
const OTHER_B = "everywhere-other-b";
const STRANGER_B = generateSessionToken();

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

  ids.principalPerson = person;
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

type Counts = { tenant_count: number; revoked_count: number };

/**
 * The definer called directly as the runtime role, the way the application
 * calls it, with explicit idle bounds in seconds (the application passes the
 * operator's AUTH_SESSION_IDLE_TIMEOUT_* values; defaults shown here).
 */
function callDefiner(
  token: string,
  aal1Sec: number | null = 720 * 60,
  aal2Sec: number | null = 60 * 60
): Promise<Counts> {
  return withTenantOrThrow(getRuntimeSql(), TENANT_A, async (tx) => {
    const rows = (await tx`
      SELECT tenant_count, revoked_count
      FROM awcms_end_own_sessions_everywhere(
        ${hashSessionToken(token)}, NULL, ${aal1Sec}::int, ${aal2Sec}::int
      )
    `) as Counts[];

    return rows[0]!;
  });
}

/** Admin-side: set a session's assurance level and how long ago it was last active. */
async function setActivity(
  token: string,
  assurance: "aal1" | "aal2",
  idleMinutes: number
): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_sessions
    SET assurance_level = ${assurance},
        stepped_up_at = CASE WHEN ${assurance} = 'aal2' THEN now() END,
        stepped_up_method = CASE WHEN ${assurance} = 'aal2' THEN 'totp' END,
        last_seen_at = now() - ${idleMinutes} * interval '1 minute'
    WHERE token_hash = ${hashSessionToken(token)}
  `;
}

async function liveCount(): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_sessions WHERE revoked_at IS NULL
  `) as { n: number }[];

  return rows[0]!.n;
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
        FROM awcms_end_own_sessions_everywhere(${hashSessionToken(CURRENT)}, NULL, 43200, 3600)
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
        FROM awcms_end_own_sessions_everywhere(${hashSessionToken(STRANGER_B)}, NULL, 43200, 3600)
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

  test("the function refuses an IDLE caller session and ends nothing (#1650)", async () => {
    await setActivity(CURRENT, "aal2", 90); // aal2 bound is 60 min
    const before = await liveCount();

    expect(await callDefiner(CURRENT)).toEqual({
      tenant_count: 0,
      revoked_count: 0
    });
    expect(await liveCount()).toBe(before);
    expect(await audits(TENANT_A)).toHaveLength(0);
    expect(await audits(TENANT_B)).toHaveLength(0);
  });

  test("an idle caller gets the same answer as a caller that is not live at all", async () => {
    await setActivity(CURRENT, "aal2", 90);
    await getAdminSql()`
      UPDATE awcms_sessions SET revoked_at = now()
      WHERE token_hash = ${hashSessionToken(OTHER_A)}
    `;

    const idle = await callDefiner(CURRENT);
    const revoked = await callDefiner(OTHER_A);
    const unknown = await callDefiner("everywhere-no-such-token");

    expect(idle).toEqual(revoked);
    expect(idle).toEqual(unknown);
  });

  test("a session inside its idle bound still ends the others", async () => {
    await setActivity(CURRENT, "aal2", 30);

    expect(await callDefiner(CURRENT)).toEqual({
      tenant_count: 2,
      revoked_count: 2
    });
  });

  test("the aal2 bound is stricter than the aal1 bound", async () => {
    // Same idleness, different assurance: 90 minutes is inside aal1's 12 h
    // and outside aal2's 1 h.
    await setActivity(CURRENT, "aal1", 90);
    expect((await callDefiner(CURRENT)).revoked_count).toBe(2);

    await resetDatabase();
    await seed();
    await setActivity(CURRENT, "aal2", 90);
    expect((await callDefiner(CURRENT)).revoked_count).toBe(0);

    // And aal1 has a bound of its own: 13 hours is past 12.
    await setActivity(CURRENT, "aal1", 13 * 60);
    expect((await callDefiner(CURRENT)).revoked_count).toBe(0);
  });

  test("an operator's stricter bound is honoured, a looser caller-supplied one is not", async () => {
    await setActivity(CURRENT, "aal2", 10);

    // Stricter than the default (5 min): the 10-minute-idle caller is refused.
    expect((await callDefiner(CURRENT, 720 * 60, 5 * 60)).revoked_count).toBe(
      0
    );
    expect(await liveCount()).toBe(4);

    // Outside the accepted range (aal2 ceiling is 3600 s) or NULL: the DEFAULT
    // applies — never "no limit", never the out-of-range number.
    await setActivity(CURRENT, "aal2", 90);
    for (const aal2 of [86400, 2_000_000_000, 1, 0, -1, null]) {
      expect((await callDefiner(CURRENT, 720 * 60, aal2)).revoked_count).toBe(
        0
      );
    }

    await setActivity(CURRENT, "aal1", 13 * 60);
    for (const aal1 of [2_000_000_000, 100_000, 1, 0, null]) {
      expect((await callDefiner(CURRENT, aal1, 3600)).revoked_count).toBe(0);
    }
    expect(await liveCount()).toBe(4);
  });

  test("the TypeScript caller passes the operator's configured bound", async () => {
    const saved = process.env.AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN;

    try {
      process.env.AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN = "5";
      // 10 min idle: inside the 60 min default, outside the configured 5.
      await setActivity(CURRENT, "aal2", 10);

      const tenantUser = (await getAdminSql()`
        SELECT id FROM awcms_tenant_users WHERE identity_id = ${ids.personA}
      `) as { id: string }[];
      const result = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        endOwnSessionsEverywhere(tx, {
          tenantId: TENANT_A,
          tokenHash: hashSessionToken(CURRENT),
          caller: {
            identityId: ids.personA!,
            principalId: ids.principalPerson!,
            tenantUserId: tenantUser[0]!.id
          },
          now: new Date()
        })
      );

      expect(result).toEqual({ revokedCount: 0 });
      expect(await audits(TENANT_B)).toHaveLength(0);
    } finally {
      if (saved === undefined) {
        delete process.env.AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN;
      } else {
        process.env.AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN = saved;
      }
    }
  });

  test("the caller's tenant context is restored after the function crossed tenants", async () => {
    const setting = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT_A,
      async (tx) => {
        await tx`
        SELECT * FROM awcms_end_own_sessions_everywhere(${hashSessionToken(CURRENT)}, NULL, 43200, 3600)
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

suite(
  "readiness pins on the end-everywhere function (sql/485, re-created by sql/580)",
  () => {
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

    /** The reviewed body with ONE guard edited, as a `CREATE OR REPLACE`. */
    async function mutantOf(edit: (body: string) => string): Promise<string> {
      const rows = (await getAdminSql()`
      SELECT prosrc FROM pg_proc
      WHERE oid = to_regprocedure(${SESSION_CONTAINMENT_FUNCTION})
    `) as { prosrc: string }[];
      const body = rows[0]!.prosrc;
      const edited = edit(body);

      // The mutation must actually change something, or the test proves nothing.
      expect(edited).not.toBe(body);

      return `CREATE OR REPLACE FUNCTION awcms_end_own_sessions_everywhere(
        p_token_hash text, p_correlation_id text,
        p_idle_aal1_sec integer, p_idle_aal2_sec integer)
      RETURNS TABLE (tenant_count integer, revoked_count integer)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
      AS $mutant$${edited}$mutant$`;
    }

    test.each([
      [
        "the idle predicate removed from the caller lookup",
        (b: string) =>
          b.replace(
            /\s+AND s\.last_seen_at > now\(\) - interval[\s\S]*?\);/,
            ";"
          )
      ],
      [
        "the aal2 bound replaced by the aal1 bound",
        (b: string) =>
          b.replace(
            "THEN v_idle_aal1 ELSE v_idle_aal2 END",
            "THEN v_idle_aal1 ELSE v_idle_aal1 END"
          )
      ],
      [
        "the range validation of the parameters removed (caller may loosen)",
        (b: string) =>
          b.replace(
            "WHEN p_idle_aal2_sec BETWEEN 300 AND 3600",
            "WHEN p_idle_aal2_sec IS NOT NULL"
          )
      ],
      [
        "the idle comparison inverted",
        (b: string) =>
          b.replace(
            "s.last_seen_at > now() - interval",
            "s.last_seen_at < now() - interval"
          )
      ]
    ])("%s is caught by the body pin", async (_label, edit) => {
      const findings = await findingsAfter(await mutantOf(edit));

      expect(findings.join("; ")).toContain("body differs");
    });

    test("the sql/485 (text, text) overload coming back is caught", async () => {
      const findings = await findingsAfter(`
      CREATE FUNCTION awcms_end_own_sessions_everywhere(p_token_hash text, p_correlation_id text)
      RETURNS TABLE (tenant_count integer, revoked_count integer)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
      AS $f$ BEGIN RETURN QUERY SELECT 0, 0; END; $f$`);

      expect(findings.join("; ")).toContain("unreviewed overload");
    });

    test("the sql/580 column grants of the owner role are pinned both ways", async () => {
      const over = await findingsAfter(
        "GRANT SELECT (stepped_up_at) ON awcms_sessions TO awcms_session_containment"
      );
      const under = await findingsAfter(
        "REVOKE SELECT (last_seen_at) ON awcms_sessions FROM awcms_session_containment"
      );

      expect(over.join("; ")).toContain("over-granted");
      expect(under.join("; ")).toContain("under-granted");
    });

    test.each([
      [
        "a widened body",
        `CREATE OR REPLACE FUNCTION awcms_end_own_sessions_everywhere(p_token_hash text, p_correlation_id text, p_idle_aal1_sec integer, p_idle_aal2_sec integer)
       RETURNS TABLE (tenant_count integer, revoked_count integer)
       LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
       AS $f$ BEGIN RETURN QUERY SELECT 0, 0; END; $f$`,
        "body differs"
      ],
      [
        "EXECUTE for PUBLIC",
        "GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) TO PUBLIC",
        "PUBLIC"
      ],
      [
        "a second executor",
        "GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) TO awcms_worker",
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
        "ALTER FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) RESET search_path",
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
  }
);
