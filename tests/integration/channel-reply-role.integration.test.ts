/**
 * Issue #2333 (ADR-0148 section 5, ADR-0174): the reply role
 * `awcms_channel_reply` (sql/1005) and `resolveReplyCredential`, on a REAL
 * login as the role, the way a reply job will connect.
 *
 *   * a connected Facebook Page or Instagram professional account whose `reply`
 *     capability is granted gives its access token, in memory;
 *   * every other state answers a reason and never a value;
 *   * the row policies refuse on their own, without the resolver: no other
 *     purpose, provider, state, capability or tenant, and no write;
 *   * the worker and the publisher cannot read the token of an account that may
 *     only reply;
 *   * readiness pins each control: every widening mutation FAILS it.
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
import { checkWorkerSetupRoleGrants } from "../../scripts/security-readiness";
import { probeChannelReplyRole } from "../../scripts/lib/channel-reply-role-probe";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createChannelReplyCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-reply-credential-adapter";
import { revokeConnection } from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  SecretStoreError,
  type SecretStorePort
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { conversationScopesOf } from "../../src/modules/channel-accounts/domain/connection-purpose";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";

const TENANT_A = "a2333c00-0000-4000-8000-00000000000a";
const TENANT_B = "a2333c00-0000-4000-8000-00000000000b";
const ROLE = "awcms_channel_reply";
const ROLE_PASSWORD = "t2333-fixture-password";
const ROLE_FILE = "sql/1005_awcms_channel_reply_role.sql";
/** Re-created the token policy: conversation connections only (Issue #2358). */
const PURPOSE_FILE = "sql/1110_awcms_channel_connection_purpose.sql";
const GRANT_END_FILE = "sql/1111_awcms_channel_authorization_end.sql";
const TOKEN = "fixture-reply-token";
const ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 23 + 5) % 251)
  ).toString("base64")}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);

let roleLogin: Bun.SQL | undefined;

type Tx = Bun.TransactionSQL;

const asRole = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(roleLogin!, tenantId, fn);
const asApp = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, fn);

const resolve = (
  tenantId: string,
  accountId: string,
  options: { store?: SecretStorePort; env?: NodeJS.ProcessEnv } = {}
) =>
  asRole(tenantId, (tx) =>
    createChannelReplyCredentialAdapter({
      store: options.store ?? store,
      env: options.env ?? ENV
    }).resolveReplyCredential(tx, { tenantId, accountId })
  );

type Seed = {
  tenantId?: string;
  provider?: string;
  accountKind?: string;
  externalId?: string;
  status?: string;
  grantState?: string;
  /** Seconds from now; `null` never expires. */
  expiresIn?: number | null;
  purpose?: string;
  capabilities?: Record<string, string>;
  matrixVersion?: number;
  connectionId?: string;
  deleted?: boolean;
};

let sequence = 1000;

async function seed(options: Seed = {}) {
  const admin = getAdminSql();
  const tenantId = options.tenantId ?? TENANT_A;
  const provider = options.provider ?? "facebook";
  const purpose = options.purpose ?? "provider_access_token";
  let secretId: string | null = null;
  let connectionId = options.connectionId;

  if (!connectionId) {
    secretId = (
      await asApp(tenantId, (tx) =>
        store.put(tx, {
          tenantId,
          purpose: purpose as "provider_access_token",
          plaintext: TOKEN,
          createdBy: null
        })
      )
    ).secretId;

    const seconds = options.expiresIn === undefined ? 3600 : options.expiresIn;

    connectionId = (
      (await admin`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, purpose, granted_scopes, auth_mode,
           grant_state, access_secret_id, expires_at)
        VALUES (${tenantId}, ${provider}, 'conversation',
                ${conversationScopesOf(provider)}, 'oauth2',
                ${options.grantState ?? "active"}, ${secretId},
                now() + ${seconds}::int * interval '1 second')
        RETURNING id
      `) as { id: string }[]
    )[0]!.id;
  }

  const externalId = options.externalId ?? String(++sequence);
  const accountId = (
    (await admin`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, connection_id, status, deleted_at)
      VALUES (${tenantId}, ${provider}, ${options.accountKind ?? "page"},
              ${externalId}, 'Fixture', 'oauth2', ${connectionId},
              ${options.status ?? "connected"},
              ${options.deleted ? new Date() : null})
      RETURNING id
    `) as { id: string }[]
  )[0]!.id;

  for (const [capability, state] of Object.entries(
    options.capabilities ?? { reply: "granted" }
  )) {
    const granted = state === "granted";

    await admin`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES (${tenantId}, ${accountId}, ${capability}, ${state},
              ${granted ? "app_review_reference" : null},
              ${granted ? "fixture-review" : null},
              ${options.matrixVersion ?? PROVIDER_MATRIX_VERSION},
              ${granted ? new Date() : null})
    `;
  }

  return { accountId, connectionId, secretId, externalId };
}

const visibleSecrets = async (tenantId: string): Promise<string[]> =>
  (
    (await asRole(
      tenantId,
      (tx) => tx`SELECT id FROM awcms_channel_secrets ORDER BY id`
    )) as { id: string }[]
  ).map((row) => row.id);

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

const suite = integrationEnabled ? describe : describe.skip;

suite("#2333: the channel reply role against PostgreSQL", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;
    const url = new URL(process.env.DATABASE_URL!);

    url.username = ROLE;
    url.password = ROLE_PASSWORD;
    url.pathname = `/${database}`;
    await admin.unsafe(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    roleLogin = new Bun.SQL(url.toString(), { max: 2 });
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

    for (const [id, code] of [
      [TENANT_A, "reply-a"],
      [TENANT_B, "reply-b"]
    ]) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  test("a connected account that may reply gives its token and its own address", async () => {
    for (const [provider, accountKind] of [
      ["facebook", "page"],
      ["instagram", "professional_account"]
    ] as const) {
      const row = await seed({ provider, accountKind });

      expect(await resolve(TENANT_A, row.accountId)).toEqual({
        ok: true,
        credential: TOKEN,
        credentialRef: row.secretId!,
        // Only `reply` was granted: neither a message nor a comment.
        answers: { dm: false, comments: false },
        account: { provider, accountKind, externalId: row.externalId }
      });
    }

    const unbounded = await seed({ expiresIn: null });

    expect(await resolve(TENANT_A, unbounded.accountId)).toMatchObject({
      ok: true
    });
  });

  test("every other state answers its reason and never a value", async () => {
    const cases: [string, Seed, string][] = [
      ["expired grant", { grantState: "expired" }, "CONNECTION_EXPIRED"],
      ["time has passed", { expiresIn: -60 }, "CONNECTION_EXPIRED"],
      ["failed grant", { grantState: "failed" }, "CONNECTION_NOT_ACTIVE"],
      ["no capability", { capabilities: {} }, "CAPABILITY_DENIED"],
      [
        "capability denied",
        { capabilities: { reply: "denied" } },
        "CAPABILITY_DENIED"
      ],
      [
        "capability pending",
        { capabilities: { reply: "pending_approval" } },
        "CAPABILITY_DENIED"
      ],
      [
        "may only publish",
        { capabilities: { publish: "granted" } },
        "CAPABILITY_DENIED"
      ],
      [
        "granted under another matrix version",
        { matrixVersion: PROVIDER_MATRIX_VERSION + 1 },
        "CAPABILITY_DENIED"
      ],
      ["degraded account", { status: "degraded" }, "ACCOUNT_DEGRADED"],
      ["disabled account", { status: "disabled" }, "ACCOUNT_DISABLED"],
      [
        "a provider with no reviewed ingress",
        { provider: "threads", accountKind: "profile" },
        "ACCOUNT_NOT_FOUND"
      ],
      ["another tenant", { tenantId: TENANT_B }, "ACCOUNT_NOT_FOUND"]
    ];

    for (const [name, options, reason] of cases) {
      const row = await seed(options);

      expect({
        name,
        result: await resolve(TENANT_A, row.accountId)
      }).toEqual({ name, result: { ok: false, reason: reason as never } });
    }

    const row = await seed();

    expect(
      await resolve(TENANT_A, row.accountId, { env: {} as NodeJS.ProcessEnv })
    ).toEqual({ ok: false, reason: "CHANNEL_ACCOUNTS_DISABLED" });
  });

  test("a connection revoked by its tenant answers no value, and its token is gone", async () => {
    const row = await seed();

    await asApp(TENANT_A, (tx) =>
      revokeConnection(tx, store, TENANT_A, row.connectionId)
    );

    expect(await resolve(TENANT_A, row.accountId)).toEqual({
      ok: false,
      reason: "ACCOUNT_REVOKED"
    });
    expect(await visibleSecrets(TENANT_A)).toEqual([]);
  });

  test("two accounts on one connection: only the one that may reply is answered", async () => {
    const reply = await seed();
    const publish = await seed({
      connectionId: reply.connectionId,
      capabilities: { publish: "granted" }
    });

    expect(await resolve(TENANT_A, reply.accountId)).toMatchObject({
      ok: true
    });
    expect(await resolve(TENANT_A, publish.accountId)).toEqual({
      ok: false,
      reason: "CAPABILITY_DENIED"
    });
  });

  test("a token replaced between the two reads is followed once", async () => {
    const row = await seed();
    const replacement = (
      await asApp(TENANT_A, (tx) =>
        store.put(tx, {
          tenantId: TENANT_A,
          purpose: "provider_access_token",
          plaintext: "fixture-refreshed-token",
          createdBy: null
        })
      )
    ).secretId;
    let first = true;
    const swapping: SecretStorePort = {
      ...store,
      async resolve(tx, input) {
        if (first) {
          first = false;
          await getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${replacement} WHERE id = ${row.connectionId}
          `;
        }

        return store.resolve(tx, input);
      }
    };

    expect(
      await resolve(TENANT_A, row.accountId, { store: swapping })
    ).toMatchObject({ ok: true, credential: "fixture-refreshed-token" });
  });

  test("any other database role is refused by the resolver itself", async () => {
    const row = await seed();

    expect(
      await asApp(TENANT_A, (tx) =>
        createChannelReplyCredentialAdapter({
          store,
          env: ENV
        }).resolveReplyCredential(tx, {
          tenantId: TENANT_A,
          accountId: row.accountId
        })
      )
    ).toEqual({ ok: false, reason: "NOT_THE_REPLY_ROLE" });
  });

  test("a login that only assumed the role is refused too", async () => {
    const row = await seed();
    const result = await getAdminSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
      await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);

      return createChannelReplyCredentialAdapter({
        store,
        env: ENV
      }).resolveReplyCredential(tx, {
        tenantId: TENANT_A,
        accountId: row.accountId
      });
    });

    expect(result).toEqual({ ok: false, reason: "NOT_THE_REPLY_ROLE" });
  });

  test("a token that stays missing, or no key ring, is a hold and is not asked for again and again", async () => {
    const row = await seed();

    for (const [code, calls] of [
      ["SECRET_NOT_FOUND", 2],
      ["KEY_RING_UNAVAILABLE", 1]
    ] as const) {
      let asked = 0;
      const failing: SecretStorePort = {
        ...store,
        async resolve() {
          asked += 1;
          throw new SecretStoreError(code);
        }
      };

      expect(
        await resolve(TENANT_A, row.accountId, { store: failing })
      ).toEqual({ ok: false, reason: "SECRET_STORE_UNAVAILABLE" });
      expect({ code, asked }).toEqual({ code, asked: calls });
    }
  });

  test("the database alone shows the role one token and nothing else", async () => {
    const allowed = await seed();

    const hiddenSeeds: Seed[] = [
      { purpose: "provider_refresh_token" },
      { grantState: "expired" },
      { expiresIn: -60 },
      { status: "degraded" },
      { status: "deleted", deleted: true },
      { capabilities: { reply: "denied" } },
      { capabilities: { publish: "granted" } },
      { provider: "threads", accountKind: "profile" },
      { provider: "tiktok", accountKind: "creator_account" },
      { provider: "instagram", accountKind: "page" },
      { tenantId: TENANT_B }
    ];

    for (const hidden of hiddenSeeds) await seed(hidden);

    expect(await visibleSecrets(TENANT_A)).toEqual([allowed.secretId!]);

    const providers = (await asRole(
      TENANT_A,
      (tx) => tx`
        SELECT DISTINCT provider FROM awcms_channel_accounts ORDER BY 1`
    )) as { provider: string }[];
    const capabilities = (await asRole(
      TENANT_A,
      (tx) => tx`
        SELECT DISTINCT capability FROM awcms_channel_account_capabilities`
    )) as { capability: string }[];

    expect(providers.map((row) => row.provider)).toEqual([
      "facebook",
      "instagram"
    ]);
    expect(capabilities.map((row) => row.capability)).toEqual(["reply"]);
  });

  test("the role writes nothing and reads no other column or table", async () => {
    const row = await seed();

    for (const statement of [
      `UPDATE awcms_channel_accounts SET status = 'disabled' WHERE id = '${row.accountId}'`,
      `UPDATE awcms_channel_provider_connections SET grant_state = 'active'`,
      `DELETE FROM awcms_channel_secrets`,
      `INSERT INTO awcms_channel_account_capabilities (tenant_id, account_id, capability, state) VALUES ('${TENANT_A}', '${row.accountId}', 'reply', 'granted')`,
      `SELECT refresh_secret_id FROM awcms_channel_provider_connections`,
      `SELECT key_id FROM awcms_channel_secrets`,
      `SELECT 1 FROM awcms_identities`
    ]) {
      expect({
        statement,
        state: await sqlState(() =>
          asRole(TENANT_A, async (tx) => {
            await tx.unsafe(statement);
          })
        )
      }).toEqual({ statement, state: "42501" });
    }
  });

  test("the worker and the publisher cannot read the token of an account that may only reply", async () => {
    const row = await seed();

    for (const role of ["awcms_worker", "awcms_social_dispatch"]) {
      const rows = await getAdminSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
        await tx.unsafe(`SET LOCAL ROLE ${role}`);

        return (await tx`
          SELECT ciphertext FROM awcms_channel_secrets WHERE id = ${row.secretId}
        `) as unknown[];
      });

      expect({ role, rows: rows.length }).toEqual({ role, rows: 0 });
    }
  });

  test("readiness passes as shipped and fails on every widening", async () => {
    // Readiness reads the database of DATABASE_URL, not the harness's own copy.
    const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
    const secretPolicy = "awcms_channel_secrets_channel_reply_token";
    const capabilityPolicy =
      "awcms_channel_account_capabilities_channel_reply_only";
    // Every statement of these policies ends at its first `;`.
    const policyIn = (text: string, policy: string) => {
      const from = text.indexOf(`CREATE POLICY ${policy}\n`);

      expect(from).toBeGreaterThan(0);

      return text.slice(from, text.indexOf(";", from) + 1);
    };
    const shippedRole = await Bun.file(ROLE_FILE).text();
    // A function: the policy text is no replacement pattern.
    let restore = shippedRole;

    for (const [policy, file] of [
      [secretPolicy, PURPOSE_FILE],
      [capabilityPolicy, GRANT_END_FILE]
    ] as const) {
      const current = policyIn(await Bun.file(file).text(), policy);

      restore = restore.replace(policyIn(shippedRole, policy), () => current);
    }

    const widened = (find: string, replace: string) => {
      expect(restore).toContain(find);

      return restore.replace(find, replace);
    };

    const shipped = await checkWorkerSetupRoleGrants();

    expect({
      status: shipped.status,
      evidence: shipped.status === "pass" ? "" : shipped.evidence
    }).toEqual({ status: "pass", evidence: "" });
    expect(await probeChannelReplyRole(admin)).toEqual({
      ran: true,
      findings: []
    });

    const REPORT =
      "awcms_channel_report_reply_credential_rejected(uuid, uuid, uuid)";

    // The probe on its own, without the exact pins beside it.
    for (const [find, hidden] of [
      ["c.grant_state = 'active'", "an expired grant"],
      ["k.state = 'granted'", "an account whose reply is denied"],
      ["c.purpose = 'conversation'", "the token of a publishing connection"]
    ] as const) {
      try {
        await admin.unsafe(widened(find, "true")).simple();

        const probe = await probeChannelReplyRole(admin);

        expect(probe.ran).toBe(true);
        expect(probe.findings.join("\n")).toContain(hidden);
      } finally {
        await admin.unsafe(restore).simple();
      }
    }

    const mutations: [string, string, string?][] = [
      [
        "a second purpose",
        widened(
          "purpose = 'provider_access_token'",
          "purpose IN ('provider_access_token', 'provider_refresh_token')"
        )
      ],
      [
        "a publishing connection",
        widened("c.purpose = 'conversation'", "true")
      ],
      ["an expired grant", widened("c.grant_state = 'active'", "true")],
      ["a passed expiry", widened("c.expires_at > now()", "true")],
      ["a degraded account", widened("a.status = 'connected'", "true")],
      ["a deleted account", widened("a.deleted_at IS NULL", "true")],
      [
        "a capability that is not granted",
        widened("k.state = 'granted'", "true")
      ],
      [
        "the tenant correlation",
        widened("c.tenant_id = awcms_channel_secrets.tenant_id", "true")
      ],
      [
        "every capability row",
        widened(
          "USING (capability IN ('reply', 'dm', 'comments'))",
          "USING (true)"
        )
      ],
      [
        "no policy at all",
        `DROP POLICY ${secretPolicy} ON awcms_channel_secrets`
      ],
      [
        "a write",
        `GRANT UPDATE (status) ON awcms_channel_accounts TO ${ROLE}`,
        `REVOKE UPDATE (status) ON awcms_channel_accounts FROM ${ROLE}`
      ],
      [
        "another table",
        `GRANT SELECT ON awcms_tenant_users TO ${ROLE}`,
        `REVOKE SELECT ON awcms_tenant_users FROM ${ROLE}`
      ],
      [
        "a second policy",
        `CREATE POLICY reply_extra ON awcms_channel_secrets FOR SELECT TO ${ROLE} USING (true)`,
        "DROP POLICY reply_extra ON awcms_channel_secrets"
      ],
      [
        "a membership",
        `GRANT awcms_app TO ${ROLE} WITH INHERIT FALSE, SET TRUE`,
        `REVOKE awcms_app FROM ${ROLE}`
      ],
      [
        "a relaxed timeout",
        `ALTER ROLE ${ROLE} SET transaction_timeout = '1h'`,
        `ALTER ROLE ${ROLE} SET transaction_timeout = '30s'`
      ],
      [
        "a role attribute",
        `ALTER ROLE ${ROLE} REPLICATION`,
        `ALTER ROLE ${ROLE} NOREPLICATION`
      ],
      [
        "the report of a refused token for another role",
        `GRANT EXECUTE ON FUNCTION ${REPORT} TO awcms_worker`,
        `REVOKE EXECUTE ON FUNCTION ${REPORT} FROM awcms_worker`
      ],
      [
        "the report of a refused token with another owner",
        `ALTER FUNCTION ${REPORT} OWNER TO CURRENT_USER`,
        `ALTER FUNCTION ${REPORT} OWNER TO awcms_channel_grant_end`
      ],
      [
        "more rights for the owner of the report",
        "GRANT DELETE ON awcms_channel_provider_connections TO awcms_channel_grant_end",
        "REVOKE DELETE ON awcms_channel_provider_connections FROM awcms_channel_grant_end"
      ],
      [
        "the accounts no longer end with the grant",
        "ALTER TABLE awcms_channel_provider_connections DISABLE TRIGGER awcms_channel_provider_connections_authorization_ended",
        "ALTER TABLE awcms_channel_provider_connections ENABLE TRIGGER awcms_channel_provider_connections_authorization_ended"
      ],
      [
        "a definer function",
        `CREATE FUNCTION reply_probe_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
        "DROP FUNCTION reply_probe_definer()"
      ]
    ];

    for (const [name, sql, undo] of mutations) {
      try {
        await admin.unsafe(sql).simple();
        expect({
          name,
          status: (await checkWorkerSetupRoleGrants()).status
        }).toEqual({ name, status: "fail" });
      } finally {
        await admin.unsafe(undo ?? restore).simple();
      }
    }

    expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
    await admin.close({ timeout: 1 });
  }, 120_000);
});
