/**
 * Issue #1405, ADR-0168 slice S2b (`sql/472`) — the passkey credential and
 * challenge tables, BEFORE any caller exists.
 *
 * What is proven here is what the DATABASE enforces, so that S3 writes against
 * invariants rather than promises:
 *
 * - `awcms_principal_passkeys` is global; `awcms_app` holds SELECT and
 *   column-level INSERT/UPDATE only (no DELETE, and none of the columns
 *   registration fixes); the guard trigger keeps `sign_count` and
 *   `gate_eligible_at` monotonic, never clears a clone suspicion, freezes a
 *   revoked row, and stamps from the database clock.
 * - `awcms_passkey_challenges` is FORCE RLS, bound per purpose (no usernameless
 *   challenge is representable, Q3), TTL-capped at INSERT, and single-use:
 *   immutable except for one consumption, never of an expired row.
 * - The compare-and-set shapes S3 will issue (README M2) are atomic: of two
 *   concurrent writers exactly one wins.
 * - A session or handoff code can name a passkey only of its own principal.
 * - The worker gets the purge columns and DELETE, never the digest.
 * - The `security:readiness` pin (`findPasskeyStoreGuardDrift`) is clean on a
 *   migrated database and goes RED on a widened grant, a disabled trigger or a
 *   weakened body.
 *
 * Every application assertion runs as the real `awcms_app` login (and the
 * worker ones as the real `awcms_worker` login), never as a superuser.
 *
 * MUTATION PROOFS (each applied to `sql/472`, observed RED, reverted):
 * - `GRANT UPDATE` table-wide instead of by column -> "registration-fixed
 *   columns" RED.
 * - delete the `sign_count` rule from the guard -> "counter never goes down" RED.
 * - delete the `gate_eligible_at` rule -> "cool-down only extended" RED.
 * - delete `GREATEST(..., now())` at INSERT -> "back-dated cool-down" RED.
 * - delete the frozen-revoked rule -> "revoked passkey is frozen" RED.
 * - delete the clone rule -> "clone suspicion never cleared" RED.
 * - challenge guard: delete the `OLD.consumed_at IS NOT NULL` rule -> "consumed
 *   once" RED; delete the expiry rule -> "expired cannot be consumed" RED;
 *   delete the immutability tuple -> "binding cannot be rewritten" RED; delete
 *   the INSERT TTL rule -> "TTL at INSERT" RED.
 * - `binding_check`: allow `step_up` without a session -> "binding" RED.
 * - delete the session owner guard's identity join -> "own principal" RED.
 * - `REVOKE DELETE` removed for `awcms_app` on challenges -> "worker" RED.
 * - `GRANT SELECT` (all columns) to the worker -> "worker" RED.
 *
 * Security audit follow-ups of PR #1592 (each applied, RED, reverted):
 * - M1: skip the ceremony check / drop its tenant-context predicate / its
 *   principal predicate / its 15-minute window / make the ceremony index
 *   non-unique -> "M1" RED. M5: drop the NULL refusal -> "M5" RED.
 * - M2: drop the identity's tenant predicate -> "tenant-isolated" RED; drop the
 *   session's identity or liveness predicate -> "M2/C1" RED; drop the MFA
 *   challenge's identity or purpose predicate -> "M2/C2" RED; drop the aal2
 *   rule -> "further factor" RED.
 * - L1: put the `ON DELETE CASCADE` FK back -> "L1" RED. L3: `now()` instead
 *   of `clock_timestamp()` -> "L3" RED. L8: validate the session FK (drop
 *   `NOT VALID`) -> `passkey-s2-schema` owner replay RED.
 * - M3 (readiness pin): accept `tgenabled <> 'D'`, or skip the exact trigger
 *   set -> "readiness pin" RED.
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
  appRoleActivated,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import {
  findPasskeyStoreGuardDrift,
  PASSKEY_APP_UPDATE_COLUMNS
} from "../../scripts/lib/passkey-store-readiness";

const TENANT = "d1405b00-0000-4000-8000-000000000001";
const OTHER_TENANT = "d1405b00-0000-4000-8000-000000000002";
const RP_ID = "awcms.example";

const describeIt = integrationEnabled ? describe : describe.skip;

type Person = { identityId: string; principalId: string; tenantId: string };

function app(): Bun.SQL {
  return getAppRoleSql();
}

async function seedTenant(tenantId: string, code: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenantId}, ${code}, ${code})
  `;
}

async function seedPerson(tenantId: string, login: string): Promise<Person> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${login})
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${login}, 'x')
    RETURNING id
  `) as { id: string }[];
  const identityId = identity[0]!.id;
  const principalId = await withTenantOrThrow(app(), tenantId, (tx) =>
    linkIdentityToPrincipal(tx, identityId, login)
  );

  return { identityId, principalId, tenantId };
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

type PasskeyOverrides = Partial<{
  backupEligible: boolean;
  backupState: boolean;
  coseAlg: number;
  rpId: string;
  credentialId: Uint8Array;
  gateEligibleAt: Date | null;
  registrationChallengeId: string;
  contextTenant: string;
}>;

/**
 * A completed `register` ceremony (audit M1): a challenge bound to a live
 * stepped-up session of the person, consumed — everything `sql/472` requires
 * before it admits a credential. Returns the challenge id.
 */
async function completedRegisterCeremony(person: Person): Promise<string> {
  const sessionId = await insertSession(person, null, "aal2");
  const id = await insertChallenge(person, { purpose: "register", sessionId });
  await withTenantOrThrow(
    app(),
    person.tenantId,
    (tx) =>
      tx`UPDATE awcms_passkey_challenges SET consumed_at = now() WHERE id = ${id}`
  );

  return id;
}

/** Registers a passkey AS awcms_app, through the column grant only. */
async function insertPasskey(
  person: Person,
  overrides: PasskeyOverrides = {}
): Promise<string> {
  const challengeId =
    overrides.registrationChallengeId ??
    (await completedRegisterCeremony(person));
  const gate =
    "gateEligibleAt" in overrides ? overrides.gateEligibleAt : new Date();

  return withTenantOrThrow(
    app(),
    overrides.contextTenant ?? person.tenantId,
    async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_principal_passkeys
          (principal_id, credential_id, public_key, cose_alg, sign_count,
           transports, backup_eligible, backup_state, rp_id, label,
           gate_eligible_at, registration_challenge_id)
        VALUES (${person.principalId}, ${overrides.credentialId ?? randomBytes(32)},
                ${randomBytes(77)}, ${overrides.coseAlg ?? -7}, 0,
                ${"{internal,hybrid}"}::text[],
                ${overrides.backupEligible ?? false},
                ${overrides.backupState ?? false},
                ${overrides.rpId ?? RP_ID}, 'Laptop',
                ${gate}, ${challengeId})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    }
  );
}

/** The error text of a refused write, or `null` when it was accepted. */
async function failure(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return String(error);
  }
}

async function insertChallenge(
  person: Person,
  values: {
    purpose: string;
    sessionId?: string | null;
    mfaChallengeId?: string | null;
    expiresIn?: string;
    tenantId?: string;
    contextTenant?: string;
  }
): Promise<string> {
  return withTenantOrThrow(
    app(),
    values.contextTenant ?? person.tenantId,
    async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_passkey_challenges
          (tenant_id, identity_id, session_id, mfa_challenge_id, purpose,
           challenge_hash, expires_at)
        VALUES (${values.tenantId ?? person.tenantId}, ${person.identityId},
                ${values.sessionId ?? null}, ${values.mfaChallengeId ?? null},
                ${values.purpose}, ${randomBytes(32)},
                now() + ${values.expiresIn ?? "5 minutes"}::interval)
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    }
  );
}

async function insertSession(
  person: Person,
  passkeyId: string | null,
  level: "aal1" | "aal2" = passkeyId ? "aal2" : "aal1"
): Promise<string> {
  const method = passkeyId ? "passkey" : level === "aal2" ? "totp" : null;

  return withTenantOrThrow(app(), person.tenantId, async (tx) => {
    const rows = (await tx`
      INSERT INTO awcms_sessions
        (tenant_id, identity_id, token_hash, expires_at, assurance_level,
         stepped_up_at, stepped_up_method, stepped_up_passkey_id, origin_auth)
      VALUES (${person.tenantId}, ${person.identityId},
              ${hashSessionToken(generateSessionToken())},
              now() + interval '1 hour', ${level},
              ${level === "aal2" ? new Date() : null},
              ${method}, ${passkeyId}, 'password')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

async function insertMfaChallenge(
  person: Person,
  purpose: "login" | "enrollment" = "login"
): Promise<string> {
  return withTenantOrThrow(app(), person.tenantId, async (tx) => {
    const rows = (await tx`
      INSERT INTO awcms_mfa_challenges
        (tenant_id, identity_id, challenge_token_hash, purpose, expires_at,
         enrollment_origin)
      VALUES (${person.tenantId}, ${person.identityId}, ${crypto.randomUUID()},
              ${purpose}, now() + interval '5 minutes',
              ${purpose === "enrollment" ? "login" : null})
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

/** The CAS consume S3 will issue (A6.2 + A9), as awcms_app. */
async function consume(challengeId: string): Promise<number> {
  return withTenantOrThrow(app(), TENANT, async (tx) => {
    const rows = (await tx`
      UPDATE awcms_passkey_challenges
      SET consumed_at = now()
      WHERE id = ${challengeId}
        AND consumed_at IS NULL
        AND expires_at > now()
      RETURNING id
    `) as unknown[];

    return rows.length;
  });
}

async function updatePasskey(
  id: string,
  assignments: string,
  params: unknown[] = []
): Promise<void> {
  await app().unsafe(
    `UPDATE awcms_principal_passkeys SET ${assignments} WHERE id = $1`,
    [id, ...params]
  );
}

describeIt("ADR-0168 S2b — passkey credential and challenge tables", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(TENANT, "s2b-passkey");
    await seedTenant(OTHER_TENANT, "s2b-passkey-other");
  });

  // ---- Shape -----------------------------------------------------------------

  test("the credential table is global, the challenge table is FORCE RLS, and the sql/443 refusal is gone", async () => {
    expect(appRoleActivated).toBe(true);

    const rls = (await getAdminSql()`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('awcms_principal_passkeys', 'awcms_passkey_challenges')
      ORDER BY relname
    `) as {
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }[];
    expect(rls).toEqual([
      {
        relname: "awcms_passkey_challenges",
        relrowsecurity: true,
        relforcerowsecurity: true
      },
      {
        relname: "awcms_principal_passkeys",
        relrowsecurity: false,
        relforcerowsecurity: false
      }
    ]);

    const constraints = (await getAdminSql()`
      SELECT conname FROM pg_constraint
      WHERE conname LIKE '%passkey_step_up_unavailable'
         OR conname LIKE '%stepped_up_passkey_fk'
      ORDER BY conname
    `) as { conname: string }[];
    expect(constraints.map((c) => c.conname)).toEqual([
      "awcms_session_handoff_codes_stepped_up_passkey_fk",
      "awcms_sessions_stepped_up_passkey_fk"
    ]);
  });

  // ---- Credential: grants ------------------------------------------------------

  test("as awcms_app: registration-fixed columns cannot be updated, stamps cannot be supplied, nothing can be deleted", async () => {
    const person = await seedPerson(TENANT, "grants@example.test");
    const id = await insertPasskey(person);

    for (const assignment of [
      "credential_id = '\\x00'::bytea",
      "public_key = '\\x00'::bytea",
      "cose_alg = -257",
      "backup_eligible = true",
      "rp_id = 'evil.example'",
      "principal_id = principal_id",
      "aaguid = gen_random_uuid()",
      "created_at = now()"
    ]) {
      expect(await failure(() => updatePasskey(id, assignment))).toContain(
        "permission denied"
      );
    }

    expect(
      await failure(
        () => app()`DELETE FROM awcms_principal_passkeys WHERE id = ${id}`
      )
    ).toContain("permission denied");

    expect(
      await failure(
        () => app()`
          INSERT INTO awcms_principal_passkeys
            (principal_id, credential_id, public_key, cose_alg, backup_eligible,
             backup_state, rp_id, gate_eligible_at, created_at)
          VALUES (${person.principalId}, ${randomBytes(16)}, ${randomBytes(16)},
                  -7, false, false, ${RP_ID}, now(), '2000-01-01')
        `
      )
    ).toContain("permission denied");

    // The columns that ARE granted all accept a write.
    expect(PASSKEY_APP_UPDATE_COLUMNS).toContain("label");
    await updatePasskey(id, "label = 'Phone', last_used_at = now()");
  });

  // ---- Credential: CHECKs ------------------------------------------------------

  test("CHECKs: BE=0 implies BS=0, three algorithms, a DNS rp_id, 1023-byte ids, global uniqueness even after revocation", async () => {
    const person = await seedPerson(TENANT, "checks@example.test");
    const other = await seedPerson(OTHER_TENANT, "checks-other@example.test");

    expect(
      await failure(() =>
        insertPasskey(person, {
          backupEligible: false,
          backupState: true
        })
      )
    ).toContain("awcms_principal_passkeys_backup_state_check");
    expect(
      await failure(() => insertPasskey(person, { coseAlg: -35 }))
    ).toContain("awcms_principal_passkeys_cose_alg_check");
    for (const rpId of ["localhost", "192.168.1.10", "Awcms.Example"]) {
      expect(await failure(() => insertPasskey(person, { rpId }))).toContain(
        "awcms_principal_passkeys_rp_id_check"
      );
    }
    expect(
      await failure(() =>
        insertPasskey(person, { credentialId: randomBytes(1024) })
      )
    ).toContain("awcms_principal_passkeys_credential_id_length_check");

    const shared = randomBytes(32);
    const first = await insertPasskey(person, {
      credentialId: shared
    });
    await updatePasskey(
      first,
      "revoked_at = now(), revoked_reason = 'self_service'"
    );
    // A revoked id is never attached again, to anyone.
    expect(
      await failure(() => insertPasskey(other, { credentialId: shared }))
    ).toContain("awcms_principal_passkeys_credential_id_key");
    expect(
      await failure(() => insertPasskey(person, { credentialId: shared }))
    ).toContain("awcms_principal_passkeys_credential_id_key");
  });

  test("A3: disabled_by_tenant_id only on a row an admin reset revoked", async () => {
    const person = await seedPerson(TENANT, "a3@example.test");
    const id = await insertPasskey(person);

    expect(
      await failure(() =>
        updatePasskey(id, "disabled_by_tenant_id = $2::uuid", [TENANT])
      )
    ).toContain("awcms_principal_passkeys_disabled_by_tenant_check");

    await updatePasskey(
      id,
      "revoked_at = now(), revoked_reason = 'admin_reset', disabled_by_tenant_id = $2::uuid",
      [TENANT]
    );
  });

  // ---- Credential: guard trigger ----------------------------------------------

  test("A7: the sign counter never goes down, 0 -> 0 is accepted, and the CAS has exactly one winner", async () => {
    const person = await seedPerson(TENANT, "counter@example.test");
    const id = await insertPasskey(person);

    // 0/0 (a synced passkey that never counts) is a legal write.
    await updatePasskey(id, "sign_count = 0");
    await updatePasskey(id, "sign_count = 7");
    expect(await failure(() => updatePasskey(id, "sign_count = 6"))).toContain(
      "a passkey sign counter never goes down"
    );

    // README M2's predicate, raced: two transactions presenting the same
    // counter value. The second re-evaluates its WHERE after the first commits.
    const cas = () =>
      app().begin(async (tx) => {
        const rows = (await tx`
          UPDATE awcms_principal_passkeys
          SET sign_count = 9, last_used_at = now()
          WHERE id = ${id}
            AND (sign_count < 9 OR (sign_count = 0 AND 9 = 0))
          RETURNING id
        `) as unknown[];
        await tx`SELECT pg_sleep(0.2)`;

        return rows.length;
      });
    const won = await Promise.all([cas(), cas()]);
    expect(won.sort()).toEqual([0, 1]);
  });

  test("A2/Q6: a cool-down is only ever extended, and cannot be back-dated at INSERT", async () => {
    const person = await seedPerson(TENANT, "cooldown@example.test");
    const id = await insertPasskey(person, {
      gateEligibleAt: new Date("2000-01-01T00:00:00Z")
    });

    const row = (await app()`
      SELECT gate_eligible_at >= created_at AS floored,
             created_at > now() - interval '1 minute' AS db_clock
      FROM awcms_principal_passkeys WHERE id = ${id}
    `) as { floored: boolean; db_clock: boolean }[];
    expect(row[0]).toEqual({ floored: true, db_clock: true });

    await updatePasskey(id, "gate_eligible_at = now() + interval '24 hours'");
    expect(
      await failure(() =>
        updatePasskey(id, "gate_eligible_at = now() + interval '1 hour'")
      )
    ).toContain("a passkey cool-down is only ever extended");
  });

  test("A7: a clone suspicion is never cleared, and applies only to a device-bound credential", async () => {
    const person = await seedPerson(TENANT, "clone@example.test");
    const bound = await insertPasskey(person);
    const synced = await insertPasskey(person, {
      backupEligible: true,
      backupState: true
    });

    expect(
      await failure(() => updatePasskey(synced, "clone_suspected_at = now()"))
    ).toContain("awcms_principal_passkeys_clone_suspected_check");

    await updatePasskey(
      bound,
      "clone_suspected_at = '2000-01-01T00:00:00Z'::timestamptz"
    );
    const stamped = (await app()`
      SELECT clone_suspected_at > now() - interval '1 minute' AS db_clock
      FROM awcms_principal_passkeys WHERE id = ${bound}
    `) as { db_clock: boolean }[];
    expect(stamped[0]!.db_clock).toBe(true);

    expect(
      await failure(() => updatePasskey(bound, "clone_suspected_at = NULL"))
    ).toContain("a suspected clone is never cleared");
  });

  test("a revoked passkey is frozen, and its revocation instant is the database's", async () => {
    const person = await seedPerson(TENANT, "revoked@example.test");
    const id = await insertPasskey(person);

    await updatePasskey(
      id,
      "revoked_at = '2000-01-01T00:00:00Z'::timestamptz, revoked_reason = 'self_service'"
    );
    const stamped = (await app()`
      SELECT revoked_at > now() - interval '1 minute' AS db_clock
      FROM awcms_principal_passkeys WHERE id = ${id}
    `) as { db_clock: boolean }[];
    expect(stamped[0]!.db_clock).toBe(true);

    for (const assignment of [
      "revoked_at = NULL, revoked_reason = NULL",
      "label = 'renamed'",
      "sign_count = 50",
      "revoked_reason = 'not_me'"
    ]) {
      expect(await failure(() => updatePasskey(id, assignment))).toContain(
        "a revoked passkey is frozen"
      );
    }
  });

  // ---- Challenges ---------------------------------------------------------------

  test("challenges are tenant-isolated under FORCE RLS", async () => {
    const person = await seedPerson(TENANT, "rls@example.test");
    const sessionId = await insertSession(person, null);
    const id = await insertChallenge(person, {
      purpose: "step_up",
      sessionId
    });

    const seenByOther = await withTenantOrThrow(
      app(),
      OTHER_TENANT,
      async (tx) =>
        (await tx`SELECT id FROM awcms_passkey_challenges WHERE id = ${id}`) as unknown[]
    );
    expect(seenByOther).toHaveLength(0);

    expect(
      await failure(() =>
        insertChallenge(person, {
          purpose: "step_up",
          sessionId,
          tenantId: OTHER_TENANT,
          contextTenant: TENANT
        })
      )
      // The guard's identity check (under RLS, an identity of another tenant
      // is invisible) answers before the policy's WITH CHECK does; either way
      // the row never lands in a tenant other than the context's.
    ).toMatch(/row-level security|names an identity of its own tenant/);
  });

  test("Q3/A9: every purpose names what it is bound to — no usernameless challenge exists", async () => {
    const person = await seedPerson(TENANT, "binding@example.test");
    const sessionId = await insertSession(person, null);
    const mfaChallengeId = await insertMfaChallenge(person);
    const enrollmentId = await insertMfaChallenge(person, "enrollment");

    const refused = [
      { purpose: "step_up" },
      { purpose: "step_up", mfaChallengeId },
      { purpose: "authenticate" },
      { purpose: "authenticate", sessionId },
      { purpose: "authenticate", sessionId, mfaChallengeId },
      { purpose: "register" },
      { purpose: "register", sessionId, mfaChallengeId: enrollmentId }
    ];
    for (const values of refused) {
      expect(await failure(() => insertChallenge(person, values))).toContain(
        "awcms_passkey_challenges_binding_check"
      );
    }

    await insertChallenge(person, { purpose: "step_up", sessionId });
    await insertChallenge(person, { purpose: "authenticate", mfaChallengeId });
    await insertChallenge(person, { purpose: "register", sessionId });
    await insertChallenge(person, {
      purpose: "register",
      mfaChallengeId: enrollmentId
    });

    expect(
      await failure(() =>
        withTenantOrThrow(
          app(),
          TENANT,
          (tx) => tx`
            INSERT INTO awcms_passkey_challenges
              (tenant_id, session_id, purpose, challenge_hash, expires_at)
            VALUES (${TENANT}, ${sessionId}, 'step_up', ${randomBytes(32)},
                    now() + interval '5 minutes')
          `
        )
      )
    ).toMatch(
      /null value in column "identity_id"|names an identity of its own tenant/
    );
  });

  test("TTL at INSERT: between now and fifteen minutes from now, created_at from the database clock", async () => {
    const person = await seedPerson(TENANT, "ttl@example.test");
    const sessionId = await insertSession(person, null);

    for (const expiresIn of ["1 hour", "-1 minute"]) {
      expect(
        await failure(() =>
          insertChallenge(person, { purpose: "step_up", sessionId, expiresIn })
        )
      ).toContain("a passkey challenge lives between now and fifteen minutes");
    }

    const id = await withTenantOrThrow(app(), TENANT, async (tx) => {
      const rows = (await tx`
        INSERT INTO awcms_passkey_challenges
          (tenant_id, identity_id, session_id, purpose, challenge_hash,
           created_at, expires_at)
        VALUES (${TENANT}, ${person.identityId}, ${sessionId}, 'step_up',
                ${randomBytes(32)}, '2000-01-01', now() + interval '5 minutes')
        RETURNING id, created_at > now() - interval '1 minute' AS db_clock
      `) as { id: string; db_clock: boolean }[];
      expect(rows[0]!.db_clock).toBe(true);

      return rows[0]!.id;
    });
    expect(id).toBeTruthy();
  });

  test("single use: consumed once (also under a race), never un-consumed, binding never rewritten", async () => {
    const person = await seedPerson(TENANT, "single@example.test");
    const other = await seedPerson(TENANT, "single-other@example.test");
    const sessionId = await insertSession(person, null);
    const id = await insertChallenge(person, { purpose: "step_up", sessionId });

    const raced = await Promise.all([consume(id), consume(id)]);
    expect(raced.sort()).toEqual([0, 1]);
    expect(await consume(id)).toBe(0);

    // What the consume WHERE never issues, refused by the database anyway.
    const write = (assignment: string) =>
      withTenantOrThrow(app(), TENANT, (tx) =>
        tx.unsafe(
          `UPDATE awcms_passkey_challenges SET ${assignment} WHERE id = $1`,
          [id]
        )
      );
    expect(await failure(() => write("consumed_at = NULL"))).toContain(
      "a passkey challenge is consumed once"
    );
    expect(await failure(() => write("consumed_at = now()"))).toContain(
      "a passkey challenge is consumed once"
    );

    const fresh = await insertChallenge(person, {
      purpose: "step_up",
      sessionId
    });
    const rewrite = (assignment: string, params: unknown[] = []) =>
      withTenantOrThrow(app(), TENANT, (tx) =>
        tx.unsafe(
          `UPDATE awcms_passkey_challenges SET ${assignment} WHERE id = $1`,
          [fresh, ...params]
        )
      );
    // Each rewrite rides along with a legitimate consumption, so the
    // single-consumption rule alone cannot be what refuses it.
    for (const [assignment, params] of [
      ["purpose = 'register', consumed_at = now()", []],
      ["identity_id = $2::uuid, consumed_at = now()", [other.identityId]],
      [
        "expires_at = expires_at + interval '1 minute', consumed_at = now()",
        []
      ],
      ["challenge_hash = $2::bytea, consumed_at = now()", [randomBytes(32)]]
    ] as const) {
      expect(await failure(() => rewrite(assignment, [...params]))).toContain(
        "a passkey challenge is immutable except for its single consumption"
      );
    }
    expect(await failure(() => rewrite("purpose = purpose"))).toContain(
      "the only change to a passkey challenge is its consumption"
    );
  });

  test("an expired challenge cannot be consumed, even by a write that skips the expiry predicate", async () => {
    const person = await seedPerson(TENANT, "expired@example.test");
    const sessionId = await insertSession(person, null);

    // Seed an already-expired row past the INSERT guard (admin, triggers off
    // for this one statement): the only way such a row exists is time passing.
    const admin = getAdminSql();
    const expired = await admin.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const rows = (await tx`
        INSERT INTO awcms_passkey_challenges
          (tenant_id, identity_id, session_id, purpose, challenge_hash,
           created_at, expires_at)
        VALUES (${TENANT}, ${person.identityId}, ${sessionId}, 'step_up',
                ${randomBytes(32)}, now() - interval '10 minutes',
                now() - interval '5 minutes')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });

    expect(await consume(expired)).toBe(0);
    expect(
      await failure(() =>
        withTenantOrThrow(
          app(),
          TENANT,
          (tx) =>
            tx`UPDATE awcms_passkey_challenges SET consumed_at = now() WHERE id = ${expired}`
        )
      )
    ).toContain("an expired passkey challenge cannot be consumed");
  });

  test("worker: purge columns and DELETE only, never the digest; the runtime cannot delete", async () => {
    expect(workerRoleActivated).toBe(true);
    const person = await seedPerson(TENANT, "worker@example.test");
    const sessionId = await insertSession(person, null);
    const id = await insertChallenge(person, { purpose: "step_up", sessionId });

    expect(
      await failure(() =>
        withTenantOrThrow(
          app(),
          TENANT,
          (tx) => tx`DELETE FROM awcms_passkey_challenges WHERE id = ${id}`
        )
      )
    ).toContain("permission denied");

    const worker = getWorkerRoleSql();
    const asWorker = <T>(fn: (tx: Bun.TransactionSQL) => Promise<T>) =>
      worker.begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
        return fn(tx);
      });

    expect(
      await failure(() =>
        asWorker(
          (tx) =>
            tx`SELECT challenge_hash FROM awcms_passkey_challenges WHERE id = ${id}`
        )
      )
    ).toContain("permission denied");
    expect(
      await failure(() =>
        asWorker(
          (tx) =>
            tx`UPDATE awcms_passkey_challenges SET consumed_at = now() WHERE id = ${id}`
        )
      )
    ).toContain("permission denied");
    expect(
      await failure(() =>
        asWorker(
          (tx) => tx`SELECT id FROM awcms_principal_passkeys WHERE id = ${id}`
        )
      )
    ).toContain("permission denied");

    // Since sql/550 (Issue #1608) the worker may delete only a challenge that
    // expired more than a day ago: the live one above is visible but refused.
    const refused = await asWorker(async (tx) => {
      const seen = (await tx`
        SELECT id, tenant_id, expires_at FROM awcms_passkey_challenges WHERE id = ${id}
      `) as unknown[];
      expect(seen).toHaveLength(1);

      return (await tx`
        DELETE FROM awcms_passkey_challenges WHERE id = ${id} RETURNING id
      `) as unknown[];
    });
    expect(refused).toHaveLength(0);

    // An expired-two-days-ago row (seeded past the INSERT guard, as in the
    // expired-challenge test above) is the one the purge may remove.
    const old = await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const rows = (await tx`
        INSERT INTO awcms_passkey_challenges
          (tenant_id, identity_id, session_id, purpose, challenge_hash,
           created_at, expires_at)
        VALUES (${TENANT}, ${person.identityId}, ${sessionId}, 'step_up',
                ${randomBytes(32)}, now() - interval '2 days 10 minutes',
                now() - interval '2 days 5 minutes')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
    const deleted = await asWorker(
      async (tx) =>
        (await tx`
          DELETE FROM awcms_passkey_challenges WHERE id = ${old} RETURNING id
        `) as unknown[]
    );
    expect(deleted).toHaveLength(1);
  });

  // ---- Security audit follow-ups (PR #1592) -------------------------------------

  test("M1: a credential needs a register ceremony this tenant just completed for the same principal", async () => {
    const attacker = await seedPerson(TENANT, "m1-attacker@example.test");
    const victim = await seedPerson(OTHER_TENANT, "m1-victim@example.test");
    const refusal =
      "a passkey is registered only for the principal whose register ceremony this tenant just completed";

    // The attacker's own ceremony in tenant A does not reach a principal with
    // no identity there.
    const own = await completedRegisterCeremony(attacker);
    expect(
      await failure(() =>
        insertPasskey(victim, {
          registrationChallengeId: own,
          contextTenant: TENANT
        })
      )
    ).toContain(refusal);
    // Nor does the victim's ceremony, presented from tenant A's context.
    const theirs = await completedRegisterCeremony(victim);
    expect(
      await failure(() =>
        insertPasskey(victim, {
          registrationChallengeId: theirs,
          contextTenant: TENANT
        })
      )
    ).toContain(refusal);
    // The same, by a role RLS does not bind (an owner or operator session):
    // the guard's explicit tenant predicate, not RLS, is what refuses it.
    expect(
      await failure(() =>
        getAdminSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
          await tx`
            INSERT INTO awcms_principal_passkeys
              (principal_id, credential_id, public_key, cose_alg,
               backup_eligible, backup_state, rp_id, gate_eligible_at,
               registration_challenge_id)
            VALUES (${victim.principalId}, ${randomBytes(32)}, ${randomBytes(77)},
                    -7, false, false, ${RP_ID}, now(), ${theirs})
          `;
        })
      )
    ).toContain(refusal);
    // No ceremony at all.
    expect(
      await failure(() =>
        insertPasskey(attacker, {
          registrationChallengeId: crypto.randomUUID()
        })
      )
    ).toContain(refusal);
    // A ceremony that was issued but never consumed.
    const session = await insertSession(attacker, null, "aal2");
    const pending = await insertChallenge(attacker, {
      purpose: "register",
      sessionId: session
    });
    expect(
      await failure(() =>
        insertPasskey(attacker, { registrationChallengeId: pending })
      )
    ).toContain(refusal);
    // A consumed challenge of another purpose.
    const stepUp = await insertChallenge(attacker, {
      purpose: "step_up",
      sessionId: session
    });
    expect(await consume(stepUp)).toBe(1);
    expect(
      await failure(() =>
        insertPasskey(attacker, { registrationChallengeId: stepUp })
      )
    ).toContain(refusal);
    // A register ceremony consumed longer than fifteen minutes ago.
    const stale = await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const rows = (await tx`
        INSERT INTO awcms_passkey_challenges
          (tenant_id, identity_id, session_id, purpose, challenge_hash,
           created_at, expires_at, consumed_at)
        VALUES (${TENANT}, ${attacker.identityId}, ${session}, 'register',
                ${randomBytes(32)}, now() - interval '30 minutes',
                now() - interval '25 minutes', now() - interval '29 minutes')
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
    expect(
      await failure(() =>
        insertPasskey(attacker, { registrationChallengeId: stale })
      )
    ).toContain(refusal);

    // The happy path, and one ceremony yields one credential.
    const ceremony = await completedRegisterCeremony(attacker);
    await insertPasskey(attacker, { registrationChallengeId: ceremony });
    expect(
      await failure(() =>
        insertPasskey(attacker, { registrationChallengeId: ceremony })
      )
    ).toContain("awcms_principal_passkeys_registration_challenge_key");
  });

  test("M5: a credential cannot omit its cool-down instant", async () => {
    const person = await seedPerson(TENANT, "m5@example.test");

    expect(
      await failure(() => insertPasskey(person, { gateEligibleAt: null }))
    ).toContain("a passkey is registered with an explicit cool-down instant");
  });

  test("M2/C1: a challenge names an identity and a session of its own tenant, and the session is that identity's and live", async () => {
    const person = await seedPerson(TENANT, "c1@example.test");
    const neighbour = await seedPerson(TENANT, "c1-neighbour@example.test");
    const foreign = await seedPerson(OTHER_TENANT, "c1-foreign@example.test");
    const foreignSession = await insertSession(foreign, null);
    const neighbourSession = await insertSession(neighbour, null);
    const revoked = await insertSession(person, null);
    await withTenantOrThrow(
      app(),
      TENANT,
      (tx) =>
        tx`UPDATE awcms_sessions SET revoked_at = now() WHERE id = ${revoked}`
    );

    // Tenant A's context, tenant B's identity and session.
    expect(
      await failure(() =>
        insertChallenge(foreign, {
          purpose: "step_up",
          sessionId: foreignSession,
          tenantId: TENANT,
          contextTenant: TENANT
        })
      )
    ).toContain("a passkey challenge names an identity of its own tenant");
    const sessionRefusal =
      "a passkey challenge is bound to a live session of the same identity";
    for (const sessionId of [foreignSession, neighbourSession, revoked]) {
      expect(
        await failure(() =>
          insertChallenge(person, { purpose: "step_up", sessionId })
        )
      ).toContain(sessionRefusal);
    }
  });

  test("M2/C2: register takes only an enrolment grant, authenticate only a login challenge, both live and of the same identity", async () => {
    const person = await seedPerson(TENANT, "c2@example.test");
    const neighbour = await seedPerson(TENANT, "c2-neighbour@example.test");
    const login = await insertMfaChallenge(person, "login");
    const enrollment = await insertMfaChallenge(person, "enrollment");
    const neighbours = await insertMfaChallenge(neighbour, "enrollment");
    const spent = await insertMfaChallenge(person, "enrollment");
    await withTenantOrThrow(
      app(),
      TENANT,
      (tx) =>
        tx`UPDATE awcms_mfa_challenges SET consumed_at = now() WHERE id = ${spent}`
    );
    const refusal =
      "a passkey challenge is bound to a live MFA challenge of the same identity and matching purpose";

    for (const values of [
      { purpose: "register", mfaChallengeId: login },
      { purpose: "authenticate", mfaChallengeId: enrollment },
      { purpose: "register", mfaChallengeId: neighbours },
      { purpose: "register", mfaChallengeId: spent }
    ]) {
      expect(await failure(() => insertChallenge(person, values))).toContain(
        refusal
      );
    }
    await insertChallenge(person, {
      purpose: "register",
      mfaChallengeId: enrollment
    });
    await insertChallenge(person, {
      purpose: "authenticate",
      mfaChallengeId: login
    });
  });

  test("M2: a further factor is registered only through a stepped-up session (ADR-0168 section 5.5, A8)", async () => {
    const withPasskey = await seedPerson(TENANT, "aal-passkey@example.test");
    await insertPasskey(withPasskey);
    const withTotp = await seedPerson(TENANT, "aal-totp@example.test");
    await getAdminSql()`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, factor_type, secret_ciphertext, status, activated_at)
      VALUES (${withTotp.principalId}, 'totp', 'ciphertext-not-used', 'active', now())
    `;
    const first = await seedPerson(TENANT, "aal-first@example.test");

    for (const person of [withPasskey, withTotp]) {
      const aal1 = await insertSession(person, null, "aal1");
      expect(
        await failure(() =>
          insertChallenge(person, { purpose: "register", sessionId: aal1 })
        )
      ).toContain("adding a further factor needs a stepped-up session");
      const aal2 = await insertSession(person, null, "aal2");
      await insertChallenge(person, { purpose: "register", sessionId: aal2 });
    }
    // A FIRST factor follows A8: re-authentication at the application layer.
    const aal1 = await insertSession(first, null, "aal1");
    await insertChallenge(first, { purpose: "register", sessionId: aal1 });
  });

  test("L1: removing a parent MFA challenge never removes a consumed passkey challenge", async () => {
    const person = await seedPerson(TENANT, "l1@example.test");
    const enrollment = await insertMfaChallenge(person, "enrollment");
    const id = await insertChallenge(person, {
      purpose: "register",
      mfaChallengeId: enrollment
    });
    expect(await consume(id)).toBe(1);

    await withTenantOrThrow(
      app(),
      TENANT,
      (tx) => tx`DELETE FROM awcms_mfa_challenges WHERE id = ${enrollment}`
    );
    const left = (await getAdminSql()`
      SELECT consumed_at IS NOT NULL AS consumed
      FROM awcms_passkey_challenges WHERE id = ${id}
    `) as { consumed: boolean }[];
    expect(left).toEqual([{ consumed: true }]);
  });

  test("L3: expiry at consumption is the wall clock, not the transaction start", async () => {
    const person = await seedPerson(TENANT, "l3@example.test");
    const sessionId = await insertSession(person, null);

    expect(
      await failure(() =>
        withTenantOrThrow(app(), TENANT, async (tx) => {
          const rows = (await tx`
            INSERT INTO awcms_passkey_challenges
              (tenant_id, identity_id, session_id, purpose, challenge_hash,
               expires_at)
            VALUES (${TENANT}, ${person.identityId}, ${sessionId}, 'step_up',
                    ${randomBytes(32)}, now() + interval '1 second')
            RETURNING id
          `) as { id: string }[];
          await tx`SELECT pg_sleep(1.3)`;
          await tx`
            UPDATE awcms_passkey_challenges SET consumed_at = now()
            WHERE id = ${rows[0]!.id}
          `;
        })
      )
    ).toContain("an expired passkey challenge cannot be consumed");
  });

  // ---- Sessions ---------------------------------------------------------------

  test("A2: a session can be stepped up only by a passkey of its own principal, and revoking that passkey never pins the session", async () => {
    const person = await seedPerson(TENANT, "owner@example.test");
    const stranger = await seedPerson(TENANT, "stranger@example.test");
    const own = await insertPasskey(person);
    const foreign = await insertPasskey(stranger);

    expect(await failure(() => insertSession(person, foreign))).toContain(
      "a session can only be stepped up by a passkey of its own principal"
    );

    const sessionId = await insertSession(person, own);

    // Re-pointing an existing session at a stranger's passkey is the same lie.
    expect(
      await failure(() =>
        withTenantOrThrow(
          app(),
          TENANT,
          (tx) =>
            tx`UPDATE awcms_sessions SET stepped_up_passkey_id = ${foreign} WHERE id = ${sessionId}`
        )
      )
    ).toContain(
      "a session can only be stepped up by a passkey of its own principal"
    );

    // ADR-0168 section 7: revoking a credential never silently signs anyone
    // out, and must not make the session it raised impossible to revoke.
    await updatePasskey(
      own,
      "revoked_at = now(), revoked_reason = 'self_service'"
    );
    await withTenantOrThrow(
      app(),
      TENANT,
      (tx) =>
        tx`UPDATE awcms_sessions SET revoked_at = now() WHERE id = ${sessionId}`
    );
  });

  test("A2: a handoff code is held to the same ownership rule", async () => {
    const person = await seedPerson(TENANT, "handoff@example.test");
    const stranger = await seedPerson(TENANT, "handoff-stranger@example.test");
    const foreign = await insertPasskey(stranger);
    const sessionId = await insertSession(person, null);

    // The guard is BEFORE INSERT, so it answers before the client FK would.
    expect(
      await failure(() =>
        withTenantOrThrow(
          app(),
          TENANT,
          (tx) => tx`
            INSERT INTO awcms_session_handoff_codes
              (tenant_id, client_id, code_hash, identity_id, assurance_level,
               stepped_up_method, stepped_up_passkey_id, stepped_up_at,
               redirect_uri, issued_by_session_id, expires_at)
            VALUES (${TENANT}, gen_random_uuid(), ${"ho-sha256:" + "a".repeat(64)},
                    ${person.identityId}, 'aal2', 'passkey', ${foreign}, now(),
                    'https://app.example/cb', ${sessionId},
                    now() + interval '30 seconds')
          `
        )
      )
    ).toContain(
      "a session can only be stepped up by a passkey of its own principal"
    );
  });

  // ---- security:readiness pin ----------------------------------------------------

  test("the readiness pin is clean, and RED on a widened grant, a disabled trigger and a weakened body", async () => {
    const admin = getAdminSql();
    expect(await findPasskeyStoreGuardDrift(admin)).toEqual([]);

    await admin`GRANT UPDATE ON awcms_principal_passkeys TO awcms_app`;
    try {
      expect((await findPasskeyStoreGuardDrift(admin)).join(" ")).toContain(
        "may update the columns"
      );
    } finally {
      await admin`REVOKE UPDATE ON awcms_principal_passkeys FROM awcms_app`;
      await admin.unsafe(
        `GRANT UPDATE (${PASSKEY_APP_UPDATE_COLUMNS.join(", ")}) ON awcms_principal_passkeys TO awcms_app`
      );
    }
    expect(await findPasskeyStoreGuardDrift(admin)).toEqual([]);

    await admin`ALTER TABLE awcms_sessions DISABLE TRIGGER awcms_sessions_passkey_owner_insert`;
    try {
      expect((await findPasskeyStoreGuardDrift(admin)).join(" ")).toContain(
        "awcms_sessions_passkey_owner_insert is disabled"
      );
    } finally {
      await admin`ALTER TABLE awcms_sessions ENABLE TRIGGER awcms_sessions_passkey_owner_insert`;
    }

    // Audit M3: `ENABLE REPLICA` is not `D`, and is as off as a disabled one.
    await admin`ALTER TABLE awcms_principal_passkeys ENABLE REPLICA TRIGGER awcms_principal_passkeys_guard`;
    try {
      expect((await findPasskeyStoreGuardDrift(admin)).join(" ")).toContain(
        "awcms_principal_passkeys_guard is disabled or not in the ordinary enabled state"
      );
    } finally {
      await admin`ALTER TABLE awcms_principal_passkeys ENABLE TRIGGER awcms_principal_passkeys_guard`;
    }

    // Audit M3: a later BEFORE trigger can rewrite what the guard checked.
    await admin.unsafe(
      "CREATE FUNCTION zz_audit_touch() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$ BEGIN NEW.sign_count := 0; RETURN NEW; END $$; CREATE TRIGGER zz_audit_touch BEFORE UPDATE ON awcms_principal_passkeys FOR EACH ROW EXECUTE FUNCTION zz_audit_touch();"
    );
    try {
      expect((await findPasskeyStoreGuardDrift(admin)).join(" ")).toContain(
        "awcms_principal_passkeys carries triggers"
      );
    } finally {
      await admin.unsafe(
        "DROP TRIGGER zz_audit_touch ON awcms_principal_passkeys; DROP FUNCTION zz_audit_touch();"
      );
    }

    const definition = (await admin`
      SELECT pg_get_functiondef('awcms_principal_passkeys_guard'::regproc) AS def
    `) as { def: string }[];
    await admin.unsafe(
      definition[0]!.def.replace(
        /IF NEW\.sign_count < OLD\.sign_count THEN[\s\S]*?END IF;/,
        ""
      )
    );
    try {
      expect((await findPasskeyStoreGuardDrift(admin)).join(" ")).toContain(
        "awcms_principal_passkeys_guard no longer runs its reviewed body"
      );
    } finally {
      await admin.unsafe(definition[0]!.def);
    }
    expect(await findPasskeyStoreGuardDrift(admin)).toEqual([]);
  });
});
