/**
 * ADR-0174 slice S1 (Issue #1473): the token role `awcms_social_token`
 * (sql/479), the connection's external subject id and the code hand-off that
 * clears its own reference (sql/478), and the unclaimed-connection sweep.
 *
 * Every boundary is proven on a REAL login as the role, the way the S2/S3 jobs
 * will connect (the transition guard reads `current_user`, so a superuser
 * `SET ROLE` would also do, but a login is what production runs):
 *
 *   * the reused state machine (`activateConnectionGrant`,
 *     `failConnectionGrant`, `acquireRefreshLease`, `failRefresh`) runs as the
 *     role, and the hand-off ciphertexts are gone afterwards;
 *   * what the role must NOT do is refused: a secret of another purpose, a
 *     stamped secret, a tenant/provider/scope change, an illegal transition, a
 *     version jump, reading the accounts, touching a WhatsApp row;
 *   * `awcms_social_dispatch` still sees no refresh token, code or verifier;
 *   * readiness pins every new control exactly: each widening mutation
 *     (correlation dropped, `true OR`, a purpose or state added, a re-grant, a
 *     disabled or hollowed trigger, a membership, a relaxed timeout) FAILS, the
 *     behavioural probe also reports the behavioural ones, and restoring passes;
 *   * the unclaimed sweep revokes only unclaimed Page connections past 24 hours,
 *     drains a backlog above its batch limit, and deletes their ciphertext.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  acquireRefreshLease,
  activateConnectionGrant,
  failConnectionGrant,
  failRefresh,
  sweepUnclaimedConnections
} from "../../src/modules/channel-accounts/application/connection-directory";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  checkWorkerSetupRoleGrants,
  probeSocialDispatchSecretVisibility
} from "../../scripts/security-readiness";
import { probeSocialTokenRole } from "../../scripts/lib/social-token-probe";

const TENANT_A = "a1473c00-0000-4000-8000-00000000000a";
const TENANT_B = "a1473c00-0000-4000-8000-00000000000b";
const ACTOR = "a1473c00-0000-4000-8000-0000000000ff";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1473-fixture-password";
const ROLE_FILE = "sql/479_awcms_social_token_role.sql";
// sql/482 (slice S2) re-creates the connection read and update policies and
// the transition guard; their current definitions live there.
const S2_FILE = "sql/482_awcms_social_token_exchange_writes.sql";
// sql/670 (slice S3) and sql/830 (Issue #1778) re-create the transition guard
// (the leased-swap clause, the expiry clause) and the audit insert policy;
// sql/830's text is the current one, the one to restore.
const S3_FILE = "sql/830_awcms_social_token_refresh_hardening.sql";
// sql/831 (Issue #1825) re-creates the audit insert policy; its text is current.
// sql/900 re-creates the audit policy again (Issue #1839): its text is the latest.
const S4_FILE = "sql/900_awcms_social_token_audit_transition_binding.sql";
// sql/1111 (Issue #2358) re-creates the transition guard; its text is the latest.
const GUARD_FILE = "sql/1111_awcms_channel_authorization_end.sql";
// sql/1410 (Issue #2358) re-creates the secret read policy; its text is current.
const APP_FILE = "sql/1410_awcms_channel_provider_apps.sql";
const NOW = new Date("2031-06-01T00:00:00Z");

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(23)}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);

let roleLogin: Bun.SQL | undefined;

function loginUrl(user: string, password: string, database: string): string {
  const url = new URL(process.env.DATABASE_URL!);

  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;

  return url.toString();
}

const asApp = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

const asRole = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(roleLogin!, tenantId, fn);

/** The SQLSTATE a statement fails with, or `null` when it succeeded. */
async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String((error as { errno?: unknown }).errno ?? "error");
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }
}

async function secretExists(id: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT 1 FROM awcms_channel_secrets WHERE id = ${id}
  `) as unknown[];

  return rows.length === 1;
}

async function putSecret(
  tenantId: string,
  purpose: string,
  plaintext: string
): Promise<string> {
  const stored = await asApp(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: purpose as never,
      plaintext,
      createdBy: null
    })
  );

  return stored.secretId;
}

let stateSeq = 0;

/** A callback hand-off as `completeOAuthCallback` leaves it: a consumed state with its verifier, a pending connection with its code. */
async function seedHandoff(
  tenantId: string,
  // YouTube: since sql/482 a Facebook hand-off is never activated as a grant
  // of its own (security audit L1 of PR #1638), only closed after deriving
  // its Pages (tests/integration/social-token-exchange.integration.test.ts).
  provider = "youtube"
): Promise<{ connectionId: string; codeId: string; pkceId: string }> {
  const admin = getAdminSql();
  const pkceId = await putSecret(tenantId, "oauth_pkce_verifier", "verifier");
  const codeId = await putSecret(tenantId, "oauth_authorization_code", "code");
  const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
  const state = (await admin`
    INSERT INTO awcms_channel_oauth_states
      (tenant_id, provider, state_hash, initiated_by, pkce_secret_id,
       redirect_uri_hash, requested_scopes, expires_at, consumed_at)
    VALUES (${tenantId}, ${provider}, ${hash((stateSeq += 1))}, ${ACTOR},
            ${pkceId}, ${hash(999)},
            ARRAY['pages_manage_posts', 'pages_read_engagement'],
            now() + interval '10 minutes', now())
    RETURNING id
  `) as { id: string }[];
  const connection = (await admin`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, oauth_state_id,
       pending_code_secret_id, connected_by)
    VALUES (${tenantId}, ${provider}, 'oauth2', 'pending', ${state[0]!.id},
            ${codeId}, ${ACTOR})
    RETURNING id
  `) as { id: string }[];

  return { connectionId: connection[0]!.id, codeId, pkceId };
}

async function seedLive(
  tenantId: string,
  seed: {
    provider?: string;
    grantState?: string;
    externalSubjectId?: string | null;
    createdAt?: Date;
  } = {}
): Promise<{ connectionId: string; accessId: string; refreshId: string }> {
  const accessId = await putSecret(
    tenantId,
    "provider_access_token",
    "EAAG-live"
  );
  const refreshId = await putSecret(
    tenantId,
    "provider_refresh_token",
    "R-live"
  );
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       refresh_secret_id, external_subject_id, created_at)
    VALUES (${tenantId}, ${seed.provider ?? "facebook"}, 'oauth2',
            ${seed.grantState ?? "active"}, ${accessId}, ${refreshId},
            ${seed.externalSubjectId ?? null}, ${seed.createdAt ?? new Date()})
    RETURNING id
  `) as { id: string }[];

  return { connectionId: rows[0]!.id, accessId, refreshId };
}

/** The `CREATE POLICY <name> ... );` statement of `name`: from sql/670 or sql/482 when one re-creates it, else from `file`. */
async function policyStatement(file: string, name: string): Promise<string> {
  const s4 = await Bun.file(S4_FILE).text();
  const s3 = await Bun.file(S3_FILE).text();
  const s2 = await Bun.file(S2_FILE).text();
  const app = await Bun.file(APP_FILE).text();
  const text = app.includes(`CREATE POLICY ${name}\n`)
    ? app
    : s4.includes(`CREATE POLICY ${name}\n`)
      ? s4
      : s3.includes(`CREATE POLICY ${name}\n`)
        ? s3
        : s2.includes(`CREATE POLICY ${name}\n`)
          ? s2
          : await Bun.file(file).text();
  const from = text.indexOf(`CREATE POLICY ${name}\n`);
  const to = text.indexOf("\n  );", from);

  if (from < 0 || to < 0)
    throw new Error(`no CREATE POLICY ${name} in ${file}`);

  return text.slice(from, to + "\n  );".length);
}

/**
 * The `CREATE OR REPLACE FUNCTION` block of the subject binder, read from
 * `sql/999` so a drift test can put the real body back verbatim rather than a
 * retyped copy (Issue #2063 item 1, mirroring `policyStatement` above).
 */
async function binderStatement(): Promise<string> {
  const text = await Bun.file(
    "sql/999_awcms_channel_connection_subject_binding.sql"
  ).text();
  const from = text.indexOf(
    "CREATE OR REPLACE FUNCTION awcms_channel_connection_bind_subject("
  );
  const end = text.indexOf("$function$;", from);

  if (from < 0 || end < 0) {
    throw new Error("no CREATE FUNCTION block in sql/999");
  }

  return text.slice(from, end + "$function$;".length);
}

/** Run `mutate`, read readiness and the probe, restore, read readiness again. */
async function readinessAround(
  mutate: string,
  restore: string
): Promise<{
  broken: { status: string; evidence: string };
  probeFindings: string[];
  restored: string;
}> {
  const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

  try {
    let broken: { status: string; evidence: string };
    let probeFindings: string[];

    await admin.unsafe(mutate);

    try {
      broken = await checkWorkerSetupRoleGrants();
      probeFindings = (await probeSocialTokenRole(admin)).findings;
    } finally {
      await admin.unsafe(restore);
    }

    return {
      broken,
      probeFindings,
      restored: (await checkWorkerSetupRoleGrants()).status
    };
  } finally {
    await admin.close({ timeout: 1 });
  }
}

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT_A, "stk1473-a"],
    [TENANT_B, "stk1473-b"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT_A}, 'person', 'operator') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT_A}, ${profile[0]!.id}, 'operator-1473@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${ACTOR}, ${TENANT_A}, ${identity[0]!.id})
  `;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("ADR-0174 S1: the social token role against PostgreSQL", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;

    await admin.unsafe(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    roleLogin = new Bun.SQL(loginUrl(ROLE, ROLE_PASSWORD, database), {
      max: 2
    });
  });

  afterAll(async () => {
    await roleLogin?.close({ timeout: 1 });
    roleLogin = undefined;
    // Back to the shipped state: NOLOGIN, passwordless.
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenants();
  });

  test("the login is the role itself, not a superuser and not BYPASSRLS", async () => {
    const rows = (await roleLogin!`
      SELECT current_user AS cu, session_user AS su, r.rolsuper, r.rolbypassrls
      FROM pg_roles r WHERE r.rolname = current_user
    `) as {
      cu: string;
      su: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }[];

    expect(rows[0]).toEqual({
      cu: ROLE,
      su: ROLE,
      rolsuper: false,
      rolbypassrls: false
    });
  });

  test("the reused state machine activates a hand-off as the role and erases code and verifier", async () => {
    const handoff = await seedHandoff(TENANT_A);

    // The role sees exactly the hand-off it needs before the exchange.
    const before = await asRole(TENANT_A, async (tx) =>
      (
        (await tx`SELECT id, purpose FROM awcms_channel_secrets ORDER BY purpose`) as {
          id: string;
          purpose: string;
        }[]
      ).map((row) => row.id)
    );

    expect(before.sort()).toEqual([handoff.codeId, handoff.pkceId].sort());

    const outcome = await asRole(TENANT_A, (tx) =>
      activateConnectionGrant(
        tx,
        store,
        TENANT_A,
        handoff.connectionId,
        {
          accessToken: "EAAG-page-token",
          refreshToken: "refresh-token",
          expiresAt: new Date(Date.now() + 60 * 24 * 3600 * 1000),
          refreshExpiresAt: null,
          grantedScopes: ["pages_manage_posts"],
          externalSubjectId: "subject-this-provider-does-not-bind"
        },
        new Date()
      )
    );

    expect(outcome).toEqual({ outcome: "activated" });
    expect(await secretExists(handoff.codeId)).toBe(false);
    expect(await secretExists(handoff.pkceId)).toBe(false);

    const row = (await getAdminSql()`
      SELECT c.grant_state, c.pending_code_secret_id, a.purpose AS access_purpose,
             a.created_by AS access_by, r.purpose AS refresh_purpose
      FROM awcms_channel_provider_connections c
      JOIN awcms_channel_secrets a ON a.id = c.access_secret_id
      JOIN awcms_channel_secrets r ON r.id = c.refresh_secret_id
      WHERE c.id = ${handoff.connectionId}
    `) as Record<string, unknown>[];

    expect(row[0]).toEqual({
      grant_state: "active",
      pending_code_secret_id: null,
      access_purpose: "provider_access_token",
      access_by: null,
      refresh_purpose: "provider_refresh_token"
    });

    // The role reads the token it just stored back (refresh needs it).
    const plaintext = await asRole(TENANT_A, async (tx) => {
      const ids = (await tx`
        SELECT access_secret_id FROM awcms_channel_provider_connections
        WHERE id = ${handoff.connectionId}
      `) as { access_secret_id: string }[];

      return store.resolve(tx, {
        tenantId: TENANT_A,
        secretId: ids[0]!.access_secret_id,
        purpose: "provider_access_token"
      });
    });

    expect(plaintext).toBe("EAAG-page-token");

    // The lease and a transient refresh failure, as the role.
    const lease = await asRole(TENANT_A, (tx) =>
      acquireRefreshLease(tx, TENANT_A, handoff.connectionId, new Date())
    );

    expect(lease.acquired).toBe(true);

    const failed = await asRole(TENANT_A, (tx) =>
      failRefresh(
        tx,
        TENANT_A,
        handoff.connectionId,
        lease.acquired ? lease.leaseVersion : -1,
        { permanent: false },
        new Date()
      )
    );

    expect(failed.outcome).toBe("backoff");
  });

  test("a failed exchange erases the hand-off as the role", async () => {
    const handoff = await seedHandoff(TENANT_A);

    expect(
      await asRole(TENANT_A, (tx) =>
        failConnectionGrant(tx, store, TENANT_A, handoff.connectionId)
      )
    ).toBe(true);
    expect(await secretExists(handoff.codeId)).toBe(false);
    expect(await secretExists(handoff.pkceId)).toBe(false);

    const state = (await getAdminSql()`
      SELECT grant_state FROM awcms_channel_provider_connections
      WHERE id = ${handoff.connectionId}
    `) as { grant_state: string }[];

    expect(state[0]!.grant_state).toBe("failed");
  });

  test("what the role must not do is refused, on a real login", async () => {
    const live = await seedLive(TENANT_A);
    const expired = await seedLive(TENANT_A, { grantState: "expired" });
    const whatsapp = await seedLive(TENANT_A, { provider: "whatsapp_cloud" });
    const other = await seedLive(TENANT_B);
    const webhook = await putSecret(
      TENANT_A,
      "webhook_signing_secret",
      "whsec"
    );

    // A secret of another purpose, or one stamped with an operator.
    for (const purpose of [
      "webhook_signing_secret",
      "api_token",
      "bot_token",
      "device_key",
      "oauth_authorization_code",
      "oauth_pkce_verifier"
    ]) {
      expect(
        await sqlState(() =>
          asRole(
            TENANT_A,
            (tx) => tx`
            INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
            VALUES (${TENANT_A}, ${purpose}, 'v2:k1:aa:bb:cc', 'k1')
          `
          )
        ),
        purpose
      ).toBe("42501");
    }
    expect(
      await sqlState(() =>
        asRole(
          TENANT_A,
          (tx) => tx`
          INSERT INTO awcms_channel_secrets
            (tenant_id, purpose, ciphertext, key_id, created_by)
          VALUES (${TENANT_A}, 'provider_access_token', 'v2:k1:aa:bb:cc', 'k1',
                  ${ACTOR})
        `
        )
      )
    ).toBe("42501");

    // Columns the role holds no UPDATE of.
    for (const set of [
      "tenant_id = tenant_id",
      "provider = 'instagram'",
      "business_scope_type = NULL",
      "connected_by = NULL",
      "external_subject_id = '1'"
    ]) {
      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            tx.unsafe(
              `UPDATE awcms_channel_provider_connections SET ${set} WHERE id = $1`,
              [live.connectionId]
            )
          )
        ),
        set
      ).toBe("42501");
    }

    // Illegal transitions and bounded values (the trigger).
    for (const [label, id, set] of [
      ["expired -> active", expired.connectionId, "grant_state = 'active'"],
      [
        "active -> revoked",
        live.connectionId,
        "grant_state = 'revoked', access_secret_id = NULL, refresh_secret_id = NULL"
      ],
      ["active -> pending", live.connectionId, "grant_state = 'pending'"],
      [
        "a version jump",
        live.connectionId,
        "version = version + 7, updated_at = now()"
      ],
      [
        "no version step (audit L3)",
        live.connectionId,
        "refresh_failure_count = 1, updated_at = now()"
      ],
      [
        "an expiry ten years ahead (audit L3)",
        live.connectionId,
        "expires_at = now() + interval '10 years'"
      ],
      [
        "a refresh lease parked for a week (audit L3)",
        live.connectionId,
        "refresh_lease_until = now() + interval '7 days'"
      ],
      [
        "a forged updated_at",
        live.connectionId,
        "version = version + 1, updated_at = '2000-01-01T00:00:00Z'"
      ],
      [
        "a live grant losing its access token",
        live.connectionId,
        "access_secret_id = NULL"
      ],
      [
        "a live grant's scopes",
        live.connectionId,
        "granted_scopes = ARRAY['ads_management']"
      ],
      [
        // sql/482 grants UPDATE (revoked_at) for the two closing transitions
        // only; the guard refuses the stamp anywhere else.
        "a revocation stamp without revoking (sql/482)",
        live.connectionId,
        "revoked_at = now()"
      ]
    ] as const) {
      // Each carries a legitimate version step and clock, so the refusal is
      // the control named in the label, not the version rule.
      const stamped = /version|updated_at/.test(set)
        ? set
        : `${set}, version = version + 1, updated_at = now()`;

      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            tx.unsafe(
              `UPDATE awcms_channel_provider_connections SET ${stamped} WHERE id = $1`,
              [id]
            )
          )
        ),
        label
      ).toBe("23514");
    }

    // Rows outside its view: zero rows, no error, nothing changed.
    for (const [label, run] of [
      [
        "a WhatsApp connection",
        (tx: Bun.TransactionSQL) => tx`
          UPDATE awcms_channel_provider_connections SET refresh_failure_count = 3
          WHERE id = ${whatsapp.connectionId} RETURNING id`
      ],
      [
        "another tenant's connection",
        (tx: Bun.TransactionSQL) => tx`
          UPDATE awcms_channel_provider_connections SET refresh_failure_count = 3
          WHERE id = ${other.connectionId} RETURNING id`
      ],
      [
        "a WhatsApp token",
        (tx: Bun.TransactionSQL) => tx`
          DELETE FROM awcms_channel_secrets WHERE id = ${whatsapp.accessId}
          RETURNING id`
      ],
      [
        "a webhook secret",
        (tx: Bun.TransactionSQL) => tx`
          DELETE FROM awcms_channel_secrets WHERE id = ${webhook} RETURNING id`
      ]
    ] as const) {
      const rows = (await asRole(TENANT_A, run)) as unknown[];

      expect(rows, label).toEqual([]);
    }

    expect(await secretExists(whatsapp.accessId)).toBe(true);
    expect(await secretExists(webhook)).toBe(true);

    // No account list, no ciphertext overwrite.
    expect(
      await sqlState(() =>
        asRole(TENANT_A, (tx) => tx`SELECT id FROM awcms_channel_accounts`)
      )
    ).toBe("42501");
    expect(
      await sqlState(() =>
        asRole(
          TENANT_A,
          (tx) => tx`
          UPDATE awcms_channel_secrets SET key_id = 'k1' WHERE id = ${live.accessId}`
        )
      )
    ).toBe("42501");
  });

  test("the dispatcher's view is unchanged and the token role's view is exact", async () => {
    expect(await probeSocialDispatchSecretVisibility(getAdminSql())).toEqual({
      ran: true
    });
    expect(await probeSocialTokenRole(getAdminSql())).toEqual({
      ran: true,
      findings: []
    });

    const result = await checkWorkerSetupRoleGrants();

    expect(result.status, result.evidence).toBe("pass");
    expect(result.evidence).toContain(ROLE);
    expect(result.evidence).not.toContain("WARNING");
  });

  describe("security audit M1: the role cannot widen its own view through a token pointer", () => {
    test("pointing a live social connection at a WhatsApp token, then reading it, is refused", async () => {
      const live = await seedLive(TENANT_A);
      const other = await seedLive(TENANT_A, { provider: "instagram" });
      const whatsapp = await seedLive(TENANT_A, { provider: "whatsapp_cloud" });
      const numberToken = await putSecret(
        TENANT_A,
        "provider_access_token",
        "EAAG-whatsapp-number"
      );

      await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, secret_id)
        VALUES (${TENANT_A}, 'whatsapp_cloud', 'phone_number', '628111473',
                'WA', 'oauth2', 'connected', ${numberToken})
      `;

      for (const [label, set] of [
        [
          "a WhatsApp connection's access token",
          `access_secret_id = '${whatsapp.accessId}'`
        ],
        [
          "a WhatsApp connection's refresh token",
          `refresh_secret_id = '${whatsapp.refreshId}'`
        ],
        [
          "a WhatsApp number's own token",
          `access_secret_id = '${numberToken}'`
        ],
        [
          "another social connection's token",
          `access_secret_id = '${other.accessId}'`
        ]
      ] as const) {
        expect(
          await sqlState(() =>
            asRole(TENANT_A, (tx) =>
              tx.unsafe(
                `UPDATE awcms_channel_provider_connections SET ${set}, version = version + 1, updated_at = now() WHERE id = $1`,
                [live.connectionId]
              )
            )
          ),
          label
        ).toBe("23514");
      }

      const read = await asRole(
        TENANT_A,
        (tx) => tx`
        SELECT id FROM awcms_channel_secrets
        WHERE id IN (${whatsapp.accessId}, ${whatsapp.refreshId}, ${numberToken})
      `
      );

      expect(read).toEqual([]);

      const pointer = (await getAdminSql()`
        SELECT access_secret_id, refresh_secret_id
        FROM awcms_channel_provider_connections WHERE id = ${live.connectionId}
      `) as { access_secret_id: string; refresh_secret_id: string }[];

      expect(pointer[0]).toEqual({
        access_secret_id: live.accessId,
        refresh_secret_id: live.refreshId
      });
      expect(await probeSocialDispatchSecretVisibility(getAdminSql())).toEqual({
        ran: true
      });
    });

    test("a token the role stores in the same transaction is the only pointer target", async () => {
      const live = await seedLive(TENANT_A);
      const fresh = await asRole(TENANT_A, async (tx) => {
        const stored = await store.put(tx, {
          tenantId: TENANT_A,
          purpose: "provider_access_token",
          plaintext: "EAAG-rotated",
          createdBy: null
        });

        // sql/670 (slice S3): a live pointer moves only as the completion of a
        // LEASED refresh, so the lease is taken first and released with the move.
        await acquireRefreshLease(tx, TENANT_A, live.connectionId, new Date());
        await tx`
          UPDATE awcms_channel_provider_connections
          SET access_secret_id = ${stored.secretId},
              refresh_lease_until = NULL, refresh_failure_count = 0,
              version = version + 1, updated_at = now()
          WHERE id = ${live.connectionId}
        `;

        return stored.secretId;
      });

      // Stored in an EARLIER transaction: no longer a valid target.
      const stale = await putSecret(TENANT_A, "provider_access_token", "x");
      // A token the role stores and leaves unreferenced cannot even be
      // committed since sql/482 (S1 audit L7), so the role can never hold one
      // in reserve for a later pointer.
      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            store.put(tx, {
              tenantId: TENANT_A,
              purpose: "provider_access_token",
              plaintext: "EAAG-late",
              createdBy: null
            })
          )
        )
      ).toBe("23514");

      expect(fresh).toBeTruthy();
      for (const id of [stale]) {
        expect(
          await sqlState(() =>
            asRole(
              TENANT_A,
              (tx) => tx`
              UPDATE awcms_channel_provider_connections
              SET access_secret_id = ${id}, version = version + 1, updated_at = now()
              WHERE id = ${live.connectionId}
            `
            )
          )
        ).toBe("23514");
      }
    });

    test("an activation records only requested scopes with their hash", async () => {
      const handoff = await seedHandoff(TENANT_A);

      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            activateConnectionGrant(
              tx,
              store,
              TENANT_A,
              handoff.connectionId,
              {
                accessToken: "EAAG-wide",
                refreshToken: null,
                expiresAt: null,
                refreshExpiresAt: null,
                grantedScopes: ["pages_manage_posts", "ads_management"],
                externalSubjectId: "subject-this-provider-does-not-bind"
              },
              new Date()
            )
          )
        )
      ).toBe("23514");
    });

    test("two connections cannot share one credential (unique index), and the migration names an existing duplicate", async () => {
      const live = await seedLive(TENANT_A);

      expect(
        await sqlState(
          () => getAdminSql()`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, access_secret_id)
          VALUES (${TENANT_A}, 'facebook', 'oauth2', 'active', ${live.accessId})
        `
        )
      ).toBe("23505");

      const text = await Bun.file(
        "sql/478_awcms_channel_connection_external_subject.sql"
      ).text();
      const from = text.indexOf("DO $$\nDECLARE\n  v_access bigint;");
      const to = text.indexOf("END\n$$;", from) + "END\n$$;".length;
      const precheck = text.slice(from, to);

      expect(precheck).toContain("shared by more than one provider connection");

      try {
        // The harness database (the readiness helpers above check the schema
        // only; this one needs the seeded tenant), always rolled back.
        await getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            "DROP INDEX awcms_channel_provider_connections_access_secret_unique"
          );
          await tx`
            INSERT INTO awcms_channel_provider_connections
              (tenant_id, provider, auth_mode, grant_state, access_secret_id)
            VALUES (${TENANT_A}, 'facebook', 'oauth2', 'active', ${live.accessId})
          `;

          let message = "";

          try {
            await tx.savepoint((sp) => sp.unsafe(precheck));
          } catch (error) {
            message = error instanceof Error ? error.message : String(error);
          }

          expect(message).toContain(
            "1 access and 0 refresh credential(s) are shared by more than one provider connection"
          );
          throw new Error("rollback");
        });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "rollback") {
          throw error;
        }
      }
    });
  });

  describe("readiness pins every new control exactly (mutations FAIL, restore passes)", () => {
    const policyMutations: [string, string, string, (sql: string) => string][] =
      [
        [
          "secret read: the access-token correlation dropped",
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_read",
          (text) =>
            text.replace(
              "AND c.access_secret_id = awcms_channel_secrets.id\n",
              "\n"
            )
        ],
        [
          "secret read: `true OR`",
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_read",
          (text) => text.replace("USING (\n    (", "USING (\n    true OR (")
        ],
        [
          "secret read: a revoked/failed grant's token admitted",
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_read",
          (text) =>
            text.replace(
              "c.access_secret_id = awcms_channel_secrets.id\n          AND c.grant_state IN ('active', 'expired')",
              "c.access_secret_id = awcms_channel_secrets.id\n          AND c.grant_state IN ('active', 'expired', 'failed')"
            )
        ],
        [
          "secret insert: a webhook secret admitted",
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_insert",
          (text) =>
            text.replace(
              "'provider_refresh_token')",
              "'provider_refresh_token', 'webhook_signing_secret')"
            )
        ],
        [
          "secret delete: `true OR`",
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_delete",
          (text) => text.replace("USING (\n    (", "USING (\n    true OR (")
        ],
        [
          "connection read: WhatsApp admitted",
          "awcms_channel_provider_connections",
          "awcms_channel_provider_connections_social_token_read",
          (text) => text.replace("'linkedin'", "'linkedin', 'whatsapp_cloud'")
        ],
        [
          "connection update: WITH CHECK no longer mirrors USING",
          "awcms_channel_provider_connections",
          "awcms_channel_provider_connections_social_token_update",
          (text) =>
            text.replace(
              "WITH CHECK (\n    provider IN (\n      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'\n    )\n    AND grant_state IN ('pending', 'active', 'expired', 'failed', 'revoked')",
              "WITH CHECK (\n    provider IN (\n      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin', 'whatsapp_cloud'\n    )\n    AND grant_state IN ('pending', 'active', 'expired', 'failed', 'revoked')"
            )
        ],
        [
          "state read: the pending test dropped",
          "awcms_channel_oauth_states",
          "awcms_channel_oauth_states_social_token_read",
          (text) => text.replace("AND c.grant_state = 'pending'\n", "\n")
        ]
      ];

    for (const [label, table, name, widen] of policyMutations) {
      test(`readiness FAILS with ${label}`, async () => {
        const original = await policyStatement(ROLE_FILE, name);
        const mutated = widen(original);

        expect(mutated).not.toBe(original);

        const outcome = await readinessAround(
          `DROP POLICY ${name} ON ${table}; ${mutated}`,
          `DROP POLICY ${name} ON ${table}; ${original}`
        );

        expect(outcome.broken.status, label).toBe("fail");
        expect(outcome.broken.evidence).toContain(name);
        expect(outcome.restored, `${label} restored`).toBe("pass");
      });
    }

    test("the behavioural probe alone catches a widened read and a widened insert", async () => {
      for (const [table, name, widen] of [
        [
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_read",
          (text: string) =>
            text.replace("USING (\n    (", "USING (\n    true OR (")
        ],
        [
          "awcms_channel_secrets",
          "awcms_channel_secrets_social_token_insert",
          (text: string) =>
            text.replace(
              "'provider_refresh_token')",
              "'provider_refresh_token', 'webhook_signing_secret')"
            )
        ]
      ] as const) {
        const original = await policyStatement(ROLE_FILE, name);
        const outcome = await readinessAround(
          `DROP POLICY ${name} ON ${table}; ${widen(original)}`,
          `DROP POLICY ${name} ON ${table}; ${original}`
        );

        expect(outcome.probeFindings.length, name).toBeGreaterThan(0);
      }
    });

    const mutations: [string, string, string][] = [
      [
        "UPDATE (tenant_id) granted to the role",
        `GRANT UPDATE (tenant_id) ON awcms_channel_provider_connections TO ${ROLE}`,
        `REVOKE UPDATE (tenant_id) ON awcms_channel_provider_connections FROM ${ROLE}`
      ],
      [
        "an account read granted to the role",
        `GRANT SELECT (id) ON awcms_channel_accounts TO ${ROLE}`,
        `REVOKE SELECT (id) ON awcms_channel_accounts FROM ${ROLE}`
      ],
      [
        "a connection INSERT granted to the role",
        // sql/482 grants a bounded column list for the per-Page rows; a
        // column outside it (the label) is the widening.
        `GRANT INSERT (label) ON awcms_channel_provider_connections TO ${ROLE}`,
        `REVOKE INSERT (label) ON awcms_channel_provider_connections FROM ${ROLE}`
      ],
      [
        "a ciphertext UPDATE granted to the role",
        `GRANT UPDATE (ciphertext) ON awcms_channel_secrets TO ${ROLE}`,
        `REVOKE UPDATE (ciphertext) ON awcms_channel_secrets FROM ${ROLE}`
      ],
      [
        "the transition guard disabled",
        "ALTER TABLE awcms_channel_provider_connections DISABLE TRIGGER awcms_channel_provider_connections_social_token_guard",
        "ALTER TABLE awcms_channel_provider_connections ENABLE TRIGGER awcms_channel_provider_connections_social_token_guard"
      ],
      [
        "the role made a member of awcms_social_dispatch",
        `GRANT awcms_social_dispatch TO ${ROLE} WITH INHERIT FALSE, SET TRUE`,
        `REVOKE awcms_social_dispatch FROM ${ROLE}`
      ],
      [
        "the role's transaction timeout reset",
        `ALTER ROLE ${ROLE} RESET transaction_timeout`,
        `ALTER ROLE ${ROLE} SET transaction_timeout = '30s'`
      ],
      [
        "the access-token unique index dropped (M1)",
        "DROP INDEX awcms_channel_provider_connections_access_secret_unique",
        "CREATE UNIQUE INDEX awcms_channel_provider_connections_access_secret_unique ON awcms_channel_provider_connections (tenant_id, access_secret_id) WHERE access_secret_id IS NOT NULL"
      ],
      [
        "the refresh-token unique index widened to a non-unique one (M1)",
        "DROP INDEX awcms_channel_provider_connections_refresh_secret_unique; CREATE INDEX awcms_channel_provider_connections_refresh_secret_unique ON awcms_channel_provider_connections (tenant_id, refresh_secret_id) WHERE refresh_secret_id IS NOT NULL",
        "DROP INDEX awcms_channel_provider_connections_refresh_secret_unique; CREATE UNIQUE INDEX awcms_channel_provider_connections_refresh_secret_unique ON awcms_channel_provider_connections (tenant_id, refresh_secret_id) WHERE refresh_secret_id IS NOT NULL"
      ],
      [
        "the guard set to fire only in replica mode (L1)",
        "ALTER TABLE awcms_channel_provider_connections ENABLE REPLICA TRIGGER awcms_channel_provider_connections_social_token_guard",
        "ALTER TABLE awcms_channel_provider_connections ENABLE TRIGGER awcms_channel_provider_connections_social_token_guard"
      ],
      [
        "an unreviewed BEFORE UPDATE trigger on the connections (L1)",
        "CREATE TRIGGER awcms_channel_provider_connections_zz_extra BEFORE UPDATE ON awcms_channel_provider_connections FOR EACH ROW EXECUTE FUNCTION awcms_channel_provider_connections_identity_guard()",
        "DROP TRIGGER awcms_channel_provider_connections_zz_extra ON awcms_channel_provider_connections"
      ],
      [
        "an extra policy naming the role",
        `CREATE POLICY awcms_channel_accounts_social_token_extra ON awcms_channel_accounts AS RESTRICTIVE FOR SELECT TO ${ROLE} USING (true)`,
        "DROP POLICY awcms_channel_accounts_social_token_extra ON awcms_channel_accounts"
      ]
    ];

    for (const [label, mutate, restore] of mutations) {
      test(`readiness FAILS with ${label}`, async () => {
        const outcome = await readinessAround(mutate, restore);

        expect(outcome.broken.status, label).toBe("fail");
        expect(outcome.restored, `${label} restored`).toBe("pass");
      });
    }

    test("WITHOUT the M1 fix (no pointer checks, no unique indexes) the probe's M1 canaries go red", async () => {
      const original = await Bun.file(GUARD_FILE).text();
      const from = original.indexOf(
        "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()"
      );
      const to = original.indexOf("$function$;", from) + "$function$;".length;
      const create = original.slice(from, to);
      const a = create.indexOf("  IF NEW.access_secret_id IS NOT NULL");
      const b = create.indexOf(
        "  IF OLD.grant_state = 'pending' AND NEW.grant_state = 'active'"
      );

      expect(a).toBeGreaterThan(0);
      expect(b).toBeGreaterThan(a);

      // The leased-swap clause of sql/670 would refuse these canaries too (a
      // pointer move without a lease), so it is taken out as well: this test
      // proves the M1 pointer checks and the unique indexes on their own.
      const leaseFrom = create.indexOf(
        "    -- ADR-0174 slice S3: a token pointer of a live grant"
      );
      const leaseTo = create.indexOf(
        "  ELSIF OLD.grant_state = 'active' AND NEW.grant_state IN ('expired', 'failed') THEN"
      );

      expect(leaseFrom).toBeGreaterThan(0);
      expect(leaseTo).toBeGreaterThan(leaseFrom);

      const withoutLease =
        create.slice(0, leaseFrom) + "  " + create.slice(leaseTo);
      const unfixed =
        withoutLease.slice(0, a) +
        withoutLease.slice(
          withoutLease.indexOf(
            "  IF OLD.grant_state = 'pending' AND NEW.grant_state = 'active'"
          )
        );
      const indexes =
        "CREATE UNIQUE INDEX awcms_channel_provider_connections_access_secret_unique ON awcms_channel_provider_connections (tenant_id, access_secret_id) WHERE access_secret_id IS NOT NULL; CREATE UNIQUE INDEX awcms_channel_provider_connections_refresh_secret_unique ON awcms_channel_provider_connections (tenant_id, refresh_secret_id) WHERE refresh_secret_id IS NOT NULL";
      const outcome = await readinessAround(
        `DROP INDEX awcms_channel_provider_connections_access_secret_unique; DROP INDEX awcms_channel_provider_connections_refresh_secret_unique; ${unfixed}`,
        `${create} ${indexes}`
      );
      const joined = outcome.probeFindings.join(" | ");

      expect(outcome.broken.status).toBe("fail");
      expect(joined).toContain(
        "point a social connection at a WhatsApp connection's token"
      );
      expect(joined).toContain(
        "point a social connection at a WhatsApp number's own token"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("a hollowed transition guard FAILS readiness, by the pin and by the probe", async () => {
      const original = await Bun.file(GUARD_FILE).text();
      const from = original.indexOf(
        "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()"
      );
      const to = original.indexOf("$function$;", from) + "$function$;".length;
      const create = original.slice(from, to);
      const hollow = `CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp
AS $function$ BEGIN RETURN NEW; END; $function$;`;
      const outcome = await readinessAround(hollow, create);

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_provider_connections_social_token_guard"
      );
      expect(outcome.probeFindings.join(" ")).toContain(
        "revive a failed grant"
      );
      expect(outcome.restored).toBe("pass");
    });
  });

  describe("the unclaimed connection sweep (ADR-0174 Q9, 24 hours)", () => {
    test("revokes only unclaimed Page connections past the window, drains a backlog above the limit, deletes ciphertext", async () => {
      const old = new Date(NOW.getTime() - 3 * 24 * 3600 * 1000);
      const recent = new Date(NOW.getTime() - 3600 * 1000);
      const unclaimed: { connectionId: string; accessId: string }[] = [];

      for (let i = 0; i < 7; i += 1) {
        unclaimed.push(
          await seedLive(TENANT_A, {
            externalSubjectId: `10${i}`,
            createdAt: new Date(old.getTime() + i * 1000)
          })
        );
      }

      const claimed = await seedLive(TENANT_A, {
        externalSubjectId: "200",
        createdAt: old
      });

      await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${TENANT_A}, 'facebook', 'page', '200', 'Page', 'oauth2',
                'connected', ${claimed.connectionId})
      `;

      const young = await seedLive(TENANT_A, {
        externalSubjectId: "300",
        createdAt: recent
      });
      const noSubject = await seedLive(TENANT_A, { createdAt: old });
      const whatsapp = await seedLive(TENANT_A, {
        provider: "whatsapp_cloud",
        externalSubjectId: "400",
        createdAt: old
      });

      const first = await asApp(TENANT_A, (tx) =>
        sweepUnclaimedConnections(tx, store, TENANT_A, NOW, 3)
      );
      const second = await asApp(TENANT_A, (tx) =>
        sweepUnclaimedConnections(tx, store, TENANT_A, NOW, 3)
      );
      const third = await asApp(TENANT_A, (tx) =>
        sweepUnclaimedConnections(tx, store, TENANT_A, NOW, 3)
      );
      const fourth = await asApp(TENANT_A, (tx) =>
        sweepUnclaimedConnections(tx, store, TENANT_A, NOW, 3)
      );

      expect([first, second, third, fourth]).toEqual([
        { connectionsRevoked: 3, errors: 0 },
        { connectionsRevoked: 3, errors: 0 },
        { connectionsRevoked: 1, errors: 0 },
        { connectionsRevoked: 0, errors: 0 }
      ]);

      const states = (await getAdminSql()`
        SELECT id, grant_state FROM awcms_channel_provider_connections
      `) as { id: string; grant_state: string }[];
      const stateOf = (id: string) =>
        states.find((row) => row.id === id)?.grant_state;

      for (const row of unclaimed) {
        expect(stateOf(row.connectionId)).toBe("revoked");
        expect(await secretExists(row.accessId)).toBe(false);
      }

      for (const kept of [claimed, young, noSubject, whatsapp]) {
        expect(stateOf(kept.connectionId)).toBe("active");
        expect(await secretExists(kept.accessId)).toBe(true);
      }
    });
  });

  // Issue #2010, raised by the review of PR #2060 (finding T1): the unit tests
  // grep the migration's text, which proves what it SAYS. These prove what it
  // DOES, on a real login as `awcms_social_token` — the only way the definer's
  // boundary is actually established, because inside a SECURITY DEFINER the
  // caller's RESTRICTIVE policies are silent.
  describe("the subject-binding definer's boundary (sql/999)", () => {
    const bind = (
      tx: Bun.TransactionSQL,
      tenantArg: string,
      connectionId: string,
      subject: string
    ) =>
      tx`
        SELECT awcms_channel_connection_bind_subject(
          ${tenantArg}::uuid, ${connectionId}::uuid, ${subject}
        ) AS outcome
      ` as Promise<{ outcome: string }[]>;

    const subjectOf = async (connectionId: string): Promise<string | null> => {
      const rows = (await getAdminSql()`
        SELECT external_subject_id FROM awcms_channel_provider_connections
        WHERE id = ${connectionId}::uuid
      `) as { external_subject_id: string | null }[];

      return rows[0]!.external_subject_id;
    };

    test("an Instagram pending connection binds once, and only once", async () => {
      const handoff = await seedHandoff(TENANT_A, "instagram");

      const first = await asRole(TENANT_A, (tx) =>
        bind(tx, TENANT_A, handoff.connectionId, "17841400000000001")
      );

      expect(first[0]!.outcome).toBe("BOUND");
      expect(await subjectOf(handoff.connectionId)).toBe("17841400000000001");

      // The same value again is idempotent, not an error: the job may retry.
      const again = await asRole(TENANT_A, (tx) =>
        bind(tx, TENANT_A, handoff.connectionId, "17841400000000001")
      );

      expect(again[0]!.outcome).toBe("ALREADY_BOUND");

      // A DIFFERENT value is the squat this closes, and it is refused by the
      // CHECK-shaped error, never by silently overwriting.
      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            bind(tx, TENANT_A, handoff.connectionId, "17841400000000002")
          )
        )
      ).toBe("23514");

      expect(await subjectOf(handoff.connectionId)).toBe("17841400000000001");
    });

    test("a provider whose subject is not its account is NOT_APPLICABLE, not a refusal", async () => {
      const handoff = await seedHandoff(TENANT_A, "youtube");

      const outcome = await asRole(TENANT_A, (tx) =>
        bind(tx, TENANT_A, handoff.connectionId, "UC-channel-0001")
      );

      // Distinct from NOT_BINDABLE: the connection is fine, there is simply
      // nothing to bind, so `activateConnectionGrant` carries on. Binding here
      // would refuse every legitimate registration for the provider.
      expect(outcome[0]!.outcome).toBe("NOT_APPLICABLE");
      expect(await subjectOf(handoff.connectionId)).toBeNull();
    });

    test("a connection that is not pending is NOT_BINDABLE", async () => {
      const live = await seedLive(TENANT_A, {
        provider: "instagram",
        grantState: "active"
      });

      const outcome = await asRole(TENANT_A, (tx) =>
        bind(tx, TENANT_A, live.connectionId, "17841400000000003")
      );

      expect(outcome[0]!.outcome).toBe("NOT_BINDABLE");
      expect(await subjectOf(live.connectionId)).toBeNull();
    });

    test("a tenant argument that is not the transaction's is a cross-tenant write, refused", async () => {
      const mine = await seedHandoff(TENANT_A, "instagram");

      // The definer's own 42501, raised before any row is read. Proven on the
      // transaction's OWN connection so that only the ARGUMENT differs: a
      // definer that trusted it would write across the tenant boundary,
      // because the owner is not the role the policies bound. (`seedHandoff`
      // cannot seed another tenant: `initiated_by` is half of a composite
      // foreign key with `tenant_id` (sql/318, GHSA-r7cx-c4jh-cvvw) and the
      // actor of this file belongs to TENANT_A alone.)
      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            bind(tx, TENANT_B, mine.connectionId, "17841400000000004")
          )
        )
      ).toBe("42501");

      expect(await subjectOf(mine.connectionId)).toBeNull();
    });

    test("another tenant's pending connection is invisible, so it is NOT_BINDABLE", async () => {
      // Named with the transaction's own tenant, so the argument check passes
      // and the LOOKUP is what has to refuse: it is keyed on both tenant and
      // id, and the owner is NOBYPASSRLS, so the row is not there to be found.
      const theirs = await seedLive(TENANT_B, {
        provider: "instagram",
        grantState: "pending"
      });

      const outcome = await asRole(TENANT_A, (tx) =>
        bind(tx, TENANT_A, theirs.connectionId, "17841400000000004")
      );

      expect(outcome[0]!.outcome).toBe("NOT_BINDABLE");
      expect(await subjectOf(theirs.connectionId)).toBeNull();
    });

    test("a subject id the column would refuse is refused by the function first", async () => {
      const handoff = await seedHandoff(TENANT_A, "instagram");

      for (const bad of ["", "has space", "x".repeat(129), "semi;colon"]) {
        expect(
          await sqlState(() =>
            asRole(TENANT_A, (tx) =>
              bind(tx, TENANT_A, handoff.connectionId, bad)
            )
          )
        ).toBe("22023");
      }

      expect(await subjectOf(handoff.connectionId)).toBeNull();
    });

    test("the definer is the ONLY way the token role reaches that column", async () => {
      const handoff = await seedHandoff(TENANT_A, "instagram");

      // The whole reason the definer exists: `external_subject_id` is outside
      // the role's UPDATE grant, because the unclaimed sweep of sql/478 rests
      // on it (a retention floor never depends on a column the bounded role
      // can write).
      expect(
        await sqlState(() =>
          asRole(
            TENANT_A,
            (tx) => tx`
              UPDATE awcms_channel_provider_connections
              SET external_subject_id = '17841400000000005'
              WHERE id = ${handoff.connectionId}::uuid
            `
          )
        )
      ).not.toBeNull();

      expect(await subjectOf(handoff.connectionId)).toBeNull();
    });

    test("the application runtime role may not execute the definer at all", async () => {
      const handoff = await seedHandoff(TENANT_A, "instagram");

      // EXECUTE is granted to `awcms_social_token` alone, and revoked from
      // PUBLIC, so the request-path role cannot bind a subject even though it
      // can read the connection.
      expect(
        await sqlState(() =>
          withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
            bind(tx, TENANT_A, handoff.connectionId, "17841400000000006")
          )
        )
      ).not.toBeNull();

      expect(await subjectOf(handoff.connectionId)).toBeNull();
    });
  });

  /**
   * The readiness gate's own negative paths (Issue #2063 item 1).
   *
   * The pins of Issue #2010 say what the one definer the token role may execute
   * must look like, and the sweep says nothing else may be reachable. Both were
   * asserted only in the direction that passes: the gate is GREEN on the real
   * schema. A gate that cannot go red proves nothing, so each clause is broken in
   * turn against the real database and put back in `readinessAround`'s `finally`.
   */
  describe("ADR-0174 S1: the subject-binding gate can go RED (Issue #2063)", () => {
    const SIGNATURE = "awcms_channel_connection_bind_subject(uuid, uuid, text)";

    test("a SECOND definer the token role may execute is a finding", async () => {
      // The whole point of the admission: ONE reviewed definer, not "definers
      // are fine now". A plain `SELECT` is enough -- what is wrong is that the
      // role can reach it at all.
      const outcome = await readinessAround(
        `CREATE FUNCTION awcms_probe_second_definer() RETURNS text
           LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
           AS 'SELECT ''x''::text';
         GRANT EXECUTE ON FUNCTION awcms_probe_second_definer() TO awcms_social_token;`,
        `DROP FUNCTION IF EXISTS awcms_probe_second_definer();`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain("awcms_probe_second_definer");
      expect(outcome.restored).toBe("pass");
    });

    test("a WIDENED executor list on the reviewed definer is a finding", async () => {
      // The pin names who may execute it. Handing the application role the same
      // EXECUTE would let a request path write the column the unclaimed sweep
      // rests on, which is the whole reason the write is behind a definer.
      const outcome = await readinessAround(
        `GRANT EXECUTE ON FUNCTION ${SIGNATURE} TO awcms_app;`,
        `REVOKE EXECUTE ON FUNCTION ${SIGNATURE} FROM awcms_app;`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_connection_bind_subject"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("a DRIFTED owner on the reviewed definer is a finding", async () => {
      // The body runs with the owner's privileges, so the owner IS the boundary.
      // Another definer owner is used as the wrong owner: it exists, it is
      // NOLOGIN, and it holds grants of its own -- exactly the shape of mistake
      // that would go unnoticed without this pin.
      const outcome = await readinessAround(
        `ALTER FUNCTION ${SIGNATURE} OWNER TO awcms_channel_claim_locator;`,
        `ALTER FUNCTION ${SIGNATURE} OWNER TO awcms_channel_subject_binder;`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_connection_bind_subject"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("a DRIFTED body on the reviewed definer is a finding", async () => {
      // The body is replaced by one that binds nothing and answers BOUND to
      // everything -- the drift the pin exists to catch. It is put back from
      // `sql/999` itself, so the restore cannot be a retyped approximation.
      const original = await binderStatement();

      expect(original).toContain("v_provider");

      const outcome = await readinessAround(
        `CREATE OR REPLACE FUNCTION awcms_channel_connection_bind_subject(
           p_tenant_id uuid, p_connection_id uuid, p_external_subject_id text
         ) RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER
           SET search_path = public, pg_temp
           AS 'SELECT ''BOUND''::text';`,
        original
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_connection_bind_subject"
      );
      expect(outcome.restored).toBe("pass");
    });
  });

  /**
   * The unclaimed sweep against a BOUND connection (Issue #2063 item 2).
   *
   * PR #2060 argued that binding a subject changes nothing for the sweep,
   * because the sweep rests on "no account rows point at this connection" and
   * not on the subject. That argument is correct in the code and was asserted
   * nowhere: every sweep case used a connection with a NULL subject or a
   * provider the binder does not touch. So the one case the argument is ABOUT
   * had no test.
   */
  describe("ADR-0174 S1: a bound Instagram connection still sweeps (Issue #2063)", () => {
    test("a bound subject does not shield an unclaimed connection from the sweep", async () => {
      const old = new Date(NOW.getTime() - 48 * 60 * 60 * 1000);

      // Bound exactly as a real activation leaves it, and claimed by nobody.
      const bound = await seedLive(TENANT_A, {
        provider: "instagram",
        externalSubjectId: "17841400000000009",
        createdAt: old
      });

      const swept = await asApp(TENANT_A, (tx) =>
        sweepUnclaimedConnections(tx, store, TENANT_A, NOW, 5)
      );

      // The sweep answers `{ connectionsRevoked, errors }`, and earlier cases in
      // this suite can leave sweepable rows behind, so the count is a lower
      // bound; the proof that THIS connection was swept is the row below.
      expect(swept.errors).toBe(0);
      expect(swept.connectionsRevoked).toBeGreaterThan(0);

      const states = (await getAdminSql()`
        SELECT id, grant_state, external_subject_id
        FROM awcms_channel_provider_connections
        WHERE id = ${bound.connectionId}
      `) as {
        id: string;
        grant_state: string;
        external_subject_id: string | null;
      }[];

      expect(states[0]!.grant_state).toBe("revoked");
      expect(await secretExists(bound.accessId)).toBe(false);

      // The subject is NOT cleared by the sweep: the definer writes NULL -> value
      // only, and nothing else writes that column, so the revoked row keeps the
      // subject it was bound to. Asserted so a future sweep that "tidies" it has
      // to argue with a test.
      expect(states[0]!.external_subject_id).toBe("17841400000000009");
    });
  });

  describe("set-once is a property of the column (Issue #2063 item 4, sql/480)", () => {
    // Every writer in this block is the ADMIN connection: the table owner, the
    // one writer that sql/479, sql/482, sql/670 and sql/830 all let through,
    // because each of those guards returns early unless `current_user` is
    // `awcms_social_token`. If the trigger of sql/480 is what it claims to be,
    // the owner is refused here too.
    test("the table owner cannot change or clear a subject that is already set, and can still bind a NULL one", async () => {
      const bound = await seedLive(TENANT_A, {
        provider: "instagram",
        externalSubjectId: "17841400000000021"
      });
      const unbound = await seedLive(TENANT_A, { provider: "instagram" });

      // 23514 is check_violation: the same code the definer of sql/999 raises
      // for the same refusal, so one error means one rule however it is reached.
      expect(
        await sqlState(
          () => getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET external_subject_id = '17841400000000022'
            WHERE id = ${bound.connectionId}
          `
        )
      ).toBe("23514");

      // The clear is the dangerous one: `external_subject_id IS NOT NULL` is the
      // sweep's predicate, so NULLing it lifts the row out of the retention
      // floor. `IS DISTINCT FROM` is what catches it; `<>` would be NULL here.
      expect(
        await sqlState(
          () => getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET external_subject_id = NULL
            WHERE id = ${bound.connectionId}
          `
        )
      ).toBe("23514");

      // Writing the SAME value is not a change, so it is not refused -- the
      // trigger guards the transition, not the statement.
      expect(
        await sqlState(
          () => getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET external_subject_id = '17841400000000021'
            WHERE id = ${bound.connectionId}
          `
        )
      ).toBeNull();

      // NULL -> value stays open: that is the binding sql/999 exists to perform.
      expect(
        await sqlState(
          () => getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET external_subject_id = '17841400000000023'
            WHERE id = ${unbound.connectionId}
          `
        )
      ).toBeNull();

      const rows = (await getAdminSql()`
        SELECT id, external_subject_id
        FROM awcms_channel_provider_connections
        WHERE id IN (${bound.connectionId}, ${unbound.connectionId})
        ORDER BY external_subject_id
      `) as { id: string; external_subject_id: string | null }[];

      expect(rows.map((row) => row.external_subject_id)).toEqual([
        "17841400000000021",
        "17841400000000023"
      ]);
    });
  });
});
