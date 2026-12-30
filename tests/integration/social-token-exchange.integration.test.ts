/**
 * ADR-0174 slice S2 (Issue #1473): the token-exchange job
 * (`social-publishing:token-exchange`) and what sql/482 lets the token role
 * `awcms_social_token` write, proven on a REAL login as that role:
 *
 *   * the job checks it is that role, and runs the Facebook exchange end to
 *     end against a fake Graph: one `active` connection per publishable Page,
 *     the hand-off closed (`revoked`), code and verifier ciphertext gone, and
 *     NO user token in any row (every secret decrypted and compared);
 *   * a code is handed to a provider at most once: a failed or unknown
 *     exchange fails the hand-off, a second run never calls the provider again,
 *     and a claim a crashed run left behind is failed as an orphan;
 *   * one failing tenant does not stop the others, and a backlog above the
 *     per-run limit drains oldest first;
 *   * the scheduled unclaimed sweep (S1 audit M3) runs as the role, re-checks
 *     after the lock (L4), audits, and erases every token of what it revokes;
 *   * what the role must NOT write is refused (a Page connection without a
 *     claimed hand-off, of another provider, with a stale token, twice, past
 *     50, an orphaned token at commit (L7), a hand-off closed with no Page, a
 *     claimed or young connection revoked, an audit row carrying text);
 *   * readiness pins each new control exactly, and the probe catches the
 *     behavioural ones (mutation FAILS, restore passes).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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

import {
  getAdminSql,
  getOwnerSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createInMemoryMetricsPort } from "../../src/lib/observability/in-memory-metrics-port";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../../src/lib/observability/metrics-port";
import { assertConnectedAsSocialTokenRole } from "../../src/lib/database/social-token-client";
import {
  revokeUnclaimedConnection,
  sweepUnclaimedConnections
} from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  type SecretStorePort
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import type {
  ChannelTokenExchanger,
  TokenExchangeResult
} from "../../src/modules/channel-accounts/domain/channel-token-exchange";
import {
  FACEBOOK_EXCHANGE_FAILURE_CODES,
  createFacebookTokenExchanger
} from "../../src/modules/social-publishing/infrastructure/facebook-token-exchange";
import {
  checkWorkerSetupRoleGrants,
  probeSocialDispatchSecretVisibility
} from "../../scripts/security-readiness";
import { probeSocialTokenRole } from "../../scripts/lib/social-token-probe";
import { runTokenExchangeJob } from "../../scripts/social-publishing-token-exchange";
import {
  FAKE_LONG_USER_TOKEN,
  FAKE_SHORT_USER_TOKEN,
  fakeFacebookGraph
} from "../support/fake-facebook-graph";

const TENANT_A = "a1473c02-0000-4000-8000-00000000000a";
const TENANT_B = "a1473c02-0000-4000-8000-00000000000b";
const ACTOR_A = "a1473c02-0000-4000-8000-0000000000fa";
const ACTOR_B = "a1473c02-0000-4000-8000-0000000000fb";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1473s2-fixture-password";
const S2_FILE = "sql/482_awcms_social_token_exchange_writes.sql";
// sql/670 (slice S3) and sql/830 (Issue #1778) re-create the transition guard
// and the audit insert policy of sql/482; the restore must put back the
// CURRENT text, which is sql/830's.
const S3_FILE = "sql/830_awcms_social_token_refresh_hardening.sql";
// sql/831 (Issue #1825) re-creates the audit insert policy once more.
// sql/900 re-creates the audit policy again (Issue #1839): its text is the latest.
const S4_FILE = "sql/900_awcms_social_token_audit_transition_binding.sql";
// sql/1111 (Issue #2358) re-creates the transition guard; its text is the latest.
const S5_FILE = "sql/1111_awcms_channel_authorization_end.sql";
const REDIRECT =
  "https://budget.example/api/v1/channel-accounts/oauth/callback";
const CORRELATION = "a1473c02-0000-4000-8000-0000000000cc";
const CODE = "AQ-fixture-code-0001";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 7) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(29)}`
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

/** A verified callback's hand-off, as `completeOAuthCallback` leaves it. */
async function seedHandoff(
  tenantId: string,
  actor: string,
  options: { provider?: string; createdAgo?: string } = {}
): Promise<{ connectionId: string; codeId: string; pkceId: string }> {
  const admin = getAdminSql();
  const provider = options.provider ?? "facebook";
  const pkceId = await putSecret(tenantId, "oauth_pkce_verifier", "verifier");
  const codeId = await putSecret(tenantId, "oauth_authorization_code", CODE);
  const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
  const state = (await admin`
    INSERT INTO awcms_channel_oauth_states
      (tenant_id, provider, state_hash, initiated_by, pkce_secret_id,
       redirect_uri_hash, requested_scopes, expires_at, consumed_at)
    VALUES (${tenantId}, ${provider}, ${hash((stateSeq += 1))}, ${actor},
            ${pkceId}, ${hash(999)},
            ARRAY['pages_manage_posts', 'pages_read_engagement'],
            now() + interval '10 minutes', now())
    RETURNING id
  `) as { id: string }[];
  const connection = (await admin`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, oauth_state_id,
       pending_code_secret_id, connected_by, created_at)
    VALUES (${tenantId}, ${provider}, 'oauth2', 'pending', ${state[0]!.id},
            ${codeId}, ${actor},
            now() - ${options.createdAgo ?? "1 minute"}::interval)
    RETURNING id
  `) as { id: string }[];

  return { connectionId: connection[0]!.id, codeId, pkceId };
}

/** A Page connection as the exchange leaves it, aged by the DATABASE clock. */
async function seedPage(
  tenantId: string,
  subject: string,
  createdAgo: string,
  grantState = "active"
): Promise<{ connectionId: string; accessId: string }> {
  const accessId = await putSecret(
    tenantId,
    "provider_access_token",
    `EAApage-${subject}`
  );
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       external_subject_id, created_at)
    VALUES (${tenantId}, 'facebook', 'oauth2', ${grantState}, ${accessId},
            ${subject}, now() - ${createdAgo}::interval)
    RETURNING id
  `) as { id: string }[];

  return { connectionId: rows[0]!.id, accessId };
}

async function secretExists(id: string): Promise<boolean> {
  return (
    (
      (await getAdminSql()`
      SELECT 1 FROM awcms_channel_secrets WHERE id = ${id}
    `) as unknown[]
    ).length === 1
  );
}

/** Every stored secret of a tenant, decrypted (the user-token probe). */
async function allPlaintexts(tenantId: string): Promise<string[]> {
  return withTenantOrThrow(getOwnerSql(), tenantId, async (tx) => {
    const rows = (await tx`
      SELECT id, purpose FROM awcms_channel_secrets WHERE tenant_id = ${tenantId}
    `) as { id: string; purpose: string }[];
    const out: string[] = [];

    for (const row of rows) {
      out.push(
        await store.resolve(tx, {
          tenantId,
          secretId: row.id,
          purpose: row.purpose as never
        })
      );
    }

    return out;
  });
}

function scripted(
  provider: string,
  answer: (connectionId: string) => TokenExchangeResult
): ChannelTokenExchanger & { calls: string[] } {
  const calls: string[] = [];

  return {
    provider,
    // Issue #1825 (audit L-d): the connector's declared vocabulary, which the
    // job holds every failure code it audits to.
    failureCodes: FACEBOOK_EXCHANGE_FAILURE_CODES,
    calls,
    async exchange(input) {
      calls.push(input.connectionId);

      return answer(input.connectionId);
    }
  };
}

const runJob = (
  exchangers: readonly ChannelTokenExchanger[],
  extra: {
    maxExchangesPerTenant?: number;
    unclaimedSweepLimit?: number;
    store?: SecretStorePort;
  } = {}
) =>
  runTokenExchangeJob(roleLogin!, {
    exchangers,
    redirectUri: REDIRECT,
    correlationId: CORRELATION,
    store: extra.store ?? store,
    maxExchangesPerTenant: extra.maxExchangesPerTenant,
    unclaimedSweepLimit: extra.unclaimedSweepLimit
  });

async function connectionsOf(tenantId: string) {
  return (await getAdminSql()`
    SELECT id, grant_state, external_subject_id, oauth_state_id,
           access_secret_id, refresh_secret_id, pending_code_secret_id,
           connected_by, granted_scopes, revoked_at
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at, id
  `) as {
    id: string;
    grant_state: string;
    external_subject_id: string | null;
    oauth_state_id: string | null;
    access_secret_id: string | null;
    refresh_secret_id: string | null;
    pending_code_secret_id: string | null;
    connected_by: string | null;
    granted_scopes: string[];
    revoked_at: Date | null;
  }[];
}

async function auditOf(tenantId: string) {
  return (await getAdminSql()`
    SELECT action, severity, resource_id, attributes, message
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND module_key = 'channel_accounts'
    ORDER BY created_at, id
  `) as {
    action: string;
    severity: string;
    resource_id: string;
    attributes: Record<string, unknown>;
    message: string;
  }[];
}

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code, actor] of [
    [TENANT_A, "stk1473s2-a", ACTOR_A],
    [TENANT_B, "stk1473s2-b", ACTOR_B]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;

    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${id}, 'person', 'operator') RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${id}, ${profile[0]!.id}, ${`operator-${code}@example.test`}, 'x')
      RETURNING id
    `) as { id: string }[];

    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${actor}, ${id}, ${identity[0]!.id})
    `;
  }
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

/** The `CREATE ... ;` statement starting at `head` in sql/670 or sql/482 (a policy or a function). */
async function s2Statement(head: string, end: string): Promise<string> {
  // sql/670 re-creates two of these; its text wins where it has the statement.
  for (const file of [S5_FILE, S4_FILE, S3_FILE, S2_FILE]) {
    const text = await Bun.file(file).text();
    const from = text.indexOf(head);
    const to = text.indexOf(end, from);

    if (from >= 0 && to >= 0) return text.slice(from, to + end.length);
  }

  throw new Error(
    `no ${head} in ${S5_FILE}, ${S4_FILE}, ${S3_FILE} or ${S2_FILE}`
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("ADR-0174 S2: the token-exchange job as awcms_social_token", () => {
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
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenants();
  });

  test("the job's start-up check accepts the role's login and refuses a broader one", async () => {
    await assertConnectedAsSocialTokenRole(roleLogin!);
    await expect(
      assertConnectedAsSocialTokenRole(getAdminSql())
    ).rejects.toThrow(/must log in as awcms_social_token/);
  });

  test("Facebook: one connection per publishable Page, the hand-off closed, and NO user token in any row", async () => {
    const handoff = await seedHandoff(TENANT_A, ACTOR_A);
    const graph = fakeFacebookGraph({
      pages: [
        { id: "1001", accessToken: "EAApageTOKEN-one-0000000001" },
        { id: "1002", accessToken: "EAApageTOKEN-two-0000000002" },
        {
          id: "1003",
          accessToken: "EAApageTOKEN-ro-00000000003",
          tasks: ["ANALYZE"]
        }
      ],
      // A scope never requested is not recorded (the database refuses it).
      permissions: ["pages_manage_posts", "ads_management"]
    });
    const facebook = createFacebookTokenExchanger({
      appId: "123456",
      appSecret: "fixture-app-secret",
      http: graph.http
    });

    const summary = await runJob([facebook]);

    expect(summary.failedTenants).toBe(0);
    expect(summary.totals).toMatchObject({
      claimed: 1,
      derivedConnections: 2,
      failed: 0,
      errors: 0
    });

    const rows = await connectionsOf(TENANT_A);
    const parent = rows.find((row) => row.id === handoff.connectionId)!;
    const pages = rows.filter((row) => row.external_subject_id !== null);

    expect(parent).toMatchObject({
      grant_state: "revoked",
      access_secret_id: null,
      pending_code_secret_id: null
    });
    expect(parent.revoked_at).not.toBeNull();
    expect(pages.map((row) => row.external_subject_id).sort()).toEqual([
      "1001",
      "1002"
    ]);

    for (const page of pages) {
      expect(page).toMatchObject({
        grant_state: "active",
        oauth_state_id: parent.oauth_state_id,
        connected_by: ACTOR_A,
        refresh_secret_id: null,
        granted_scopes: ["pages_manage_posts"]
      });
    }

    expect(await secretExists(handoff.codeId)).toBe(false);
    expect(await secretExists(handoff.pkceId)).toBe(false);

    const plaintexts = await allPlaintexts(TENANT_A);

    expect(plaintexts.sort()).toEqual(
      ["EAApageTOKEN-one-0000000001", "EAApageTOKEN-two-0000000002"].sort()
    );
    expect(plaintexts).not.toContain(FAKE_SHORT_USER_TOKEN);
    expect(plaintexts).not.toContain(FAKE_LONG_USER_TOKEN);

    // The code went to the provider exactly once.
    expect(graph.requests.filter((r) => r.body.includes(CODE))).toHaveLength(1);

    const audit = await auditOf(TENANT_A);

    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "channel_accounts.connection.exchange_completed",
      severity: "info",
      resource_id: handoff.connectionId,
      attributes: { provider: "facebook", derivedConnections: 2 }
    });
    expect(JSON.stringify(audit)).not.toMatch(/EAA|AQ-fixture/);
  });

  test("a failed or unknown exchange fails the hand-off and the code is never sent again", async () => {
    const refused = await seedHandoff(TENANT_A, ACTOR_A, {
      createdAgo: "3 minutes"
    });
    const lost = await seedHandoff(TENANT_A, ACTOR_A, {
      createdAgo: "2 minutes"
    });
    const exchanger = scripted("facebook", (id) =>
      id === refused.connectionId
        ? {
            outcome: "failed",
            code: "FB_CODE_EXCHANGE_REFUSED",
            unknown: false
          }
        : {
            outcome: "failed",
            code: "FB_CODE_EXCHANGE_ANSWER_LOST",
            unknown: true
          }
    );

    await runJob([exchanger]);
    await runJob([exchanger]);

    expect(exchanger.calls).toEqual([refused.connectionId, lost.connectionId]);

    const rows = await connectionsOf(TENANT_A);

    expect(rows.map((row) => row.grant_state)).toEqual(["failed", "failed"]);

    for (const id of [refused.codeId, refused.pkceId, lost.codeId]) {
      expect(await secretExists(id)).toBe(false);
    }

    const audit = await auditOf(TENANT_A);

    expect(audit.map((row) => row.attributes.code)).toEqual([
      "FB_CODE_EXCHANGE_REFUSED",
      "FB_CODE_EXCHANGE_ANSWER_LOST"
    ]);
    expect(audit.every((row) => row.severity === "warning")).toBe(true);
  });

  test("L-d (issue #1825): a failure code is audited only when the connector declared it; a token-shaped or job code becomes EXCHANGE_CODE_UNDECLARED", async () => {
    const fragment = "EAAGTOKENFRAGMENT0123456789";
    const codes = [fragment, "NO_SUBJECTS", "FB_CODE_EXCHANGE_REFUSED"];
    const handoffs = [] as string[];

    for (let i = 0; i < codes.length; i += 1) {
      handoffs.push(
        (
          await seedHandoff(TENANT_A, ACTOR_A, {
            createdAgo: `${10 - i} minutes`
          })
        ).connectionId
      );
    }

    const exchanger = scripted("facebook", (id) => ({
      outcome: "failed",
      code: codes[handoffs.indexOf(id)]!,
      unknown: false
    }));

    await runJob([exchanger]);

    const audit = await auditOf(TENANT_A);

    expect(audit.map((row) => row.attributes.code)).toEqual([
      "EXCHANGE_CODE_UNDECLARED",
      "EXCHANGE_CODE_UNDECLARED",
      "FB_CODE_EXCHANGE_REFUSED"
    ]);
    expect(JSON.stringify(audit)).not.toContain(fragment);
    expect(
      (await connectionsOf(TENANT_A)).map((row) => row.grant_state)
    ).toEqual(["failed", "failed", "failed"]);
  });

  test("the code and verifier ciphertext are gone BEFORE the provider is called (a crash cannot re-send them)", async () => {
    const handoff = await seedHandoff(TENANT_A, ACTOR_A);
    const seen: {
      code: boolean;
      verifier: boolean;
      codeArg: string;
      verifierArg: string | null;
    }[] = [];
    const exchanger: ChannelTokenExchanger = {
      provider: "facebook",
      failureCodes: FACEBOOK_EXCHANGE_FAILURE_CODES,
      async exchange(input) {
        seen.push({
          code: await secretExists(handoff.codeId),
          verifier: await secretExists(handoff.pkceId),
          codeArg: input.code,
          verifierArg: input.codeVerifier
        });

        return {
          outcome: "failed",
          code: "FB_CODE_EXCHANGE_REFUSED",
          unknown: false
        };
      }
    };

    await runJob([exchanger]);

    expect(seen).toEqual([
      { code: false, verifier: false, codeArg: CODE, verifierArg: "verifier" }
    ]);
  });

  test("a claim a crashed run left behind is failed as an orphan, never exchanged", async () => {
    const orphan = await seedHandoff(TENANT_A, ACTOR_A);

    // A crashed run: claimed (code deleted), never finalised.
    await getAdminSql()`DELETE FROM awcms_channel_secrets WHERE id = ${orphan.codeId}`;

    const exchanger = scripted("facebook", () => ({
      outcome: "failed",
      code: "SHOULD_NOT_BE_CALLED",
      unknown: false
    }));
    const summary = await runJob([exchanger]);

    expect(exchanger.calls).toEqual([]);
    expect(summary.totals.orphansFailed).toBe(1);
    expect((await connectionsOf(TENANT_A))[0]!.grant_state).toBe("failed");
    expect((await auditOf(TENANT_A))[0]!.attributes).toEqual({
      provider: "facebook",
      code: "CLAIM_ABANDONED"
    });
  });

  test("one failing tenant does not stop the other, and the job reports it", async () => {
    await seedHandoff(TENANT_A, ACTOR_A);
    await seedHandoff(TENANT_B, ACTOR_B);

    // Tenant A's key ring is unavailable: its pass throws; B's must still run.
    const flaky: SecretStorePort = {
      ...store,
      resolve: (tx, input) =>
        input.tenantId === TENANT_A
          ? Promise.reject(new Error("ring unavailable for this tenant"))
          : store.resolve(tx, input)
    };
    const exchanger = scripted("facebook", () => ({
      outcome: "subjects",
      subjects: [
        {
          externalSubjectId: "5001",
          accessToken: "EAApageTOKEN-b-00000000001",
          expiresAt: null
        }
      ],
      grantedScopes: ["pages_manage_posts"]
    }));
    const failures: string[] = [];
    const summary = await runTokenExchangeJob(roleLogin!, {
      exchangers: [exchanger],
      redirectUri: REDIRECT,
      correlationId: CORRELATION,
      store: flaky,
      onTenantFailure: (tenantId) => failures.push(tenantId)
    });

    expect(summary.tenants).toBe(2);
    expect(summary.failedTenants).toBe(1);
    expect(failures).toEqual([TENANT_A]);
    expect(summary.totals.derivedConnections).toBe(1);
    expect(
      (await connectionsOf(TENANT_B)).filter(
        (row) => row.external_subject_id === "5001"
      )
    ).toHaveLength(1);
    // Tenant A's hand-off is untouched: its claim rolled back, code intact.
    expect((await connectionsOf(TENANT_A))[0]).toMatchObject({
      grant_state: "pending"
    });
    expect(
      (await connectionsOf(TENANT_A))[0]!.pending_code_secret_id
    ).not.toBeNull();
  });

  test("a backlog above the per-run limit drains oldest first, none starves", async () => {
    const seeded: string[] = [];

    for (let i = 0; i < 7; i += 1) {
      seeded.push(
        (
          await seedHandoff(TENANT_A, ACTOR_A, {
            createdAgo: `${60 - i} minutes`
          })
        ).connectionId
      );
    }

    const exchanger = scripted("facebook", () => ({
      outcome: "failed",
      code: "FB_CODE_EXCHANGE_REFUSED",
      unknown: false
    }));
    const passes: number[] = [];

    for (let run = 0; run < 4; run += 1) {
      passes.push(
        (await runJob([exchanger], { maxExchangesPerTenant: 3 })).totals.claimed
      );
    }

    expect(passes).toEqual([3, 3, 1, 0]);
    expect(exchanger.calls).toEqual(seeded);
  });

  test("the unclaimed sweep runs as the role, bounded and audited; it erases what it revokes and keeps the claimed, the young and the failed connections", async () => {
    const unclaimed = [];

    for (let i = 0; i < 5; i += 1) {
      unclaimed.push(await seedPage(TENANT_A, `70${i}`, `${3 * 24 + i} hours`));
    }

    const claimed = await seedPage(TENANT_A, "800", "3 days");

    await getAdminSql()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status, connection_id)
      VALUES (${TENANT_A}, 'facebook', 'page', '800', 'Page', 'oauth2',
              'connected', ${claimed.connectionId})
    `;

    const young = await seedPage(TENANT_A, "801", "2 hours");
    // active -> failed keeps its token; the role cannot see it to erase it,
    // so the scheduled sweep leaves it to the app path.
    const failed = await seedPage(TENANT_A, "802", "3 days", "failed");

    const revoked: number[] = [];

    for (let run = 0; run < 4; run += 1) {
      revoked.push(
        (await runJob([], { unclaimedSweepLimit: 2 })).totals.connectionsRevoked
      );
    }

    expect(revoked).toEqual([2, 2, 1, 0]);

    const rows = await connectionsOf(TENANT_A);
    const stateOf = (id: string) =>
      rows.find((row) => row.id === id)?.grant_state;

    for (const page of unclaimed) {
      expect(stateOf(page.connectionId)).toBe("revoked");
      expect(await secretExists(page.accessId)).toBe(false);
    }

    expect(stateOf(claimed.connectionId)).toBe("active");
    expect(stateOf(young.connectionId)).toBe("active");
    expect(stateOf(failed.connectionId)).toBe("failed");
    expect(await secretExists(failed.accessId)).toBe(true);

    const audit = await auditOf(TENANT_A);

    expect(audit).toHaveLength(5);
    expect(
      audit.every(
        (row) =>
          row.action === "channel_accounts.connection.unclaimed_revoked" &&
          row.severity === "warning"
      )
    ).toBe(true);

    // The app path still sweeps the failed grant with its token.
    const appSwept = await asApp(TENANT_A, async (tx) => {
      const clock = (await tx`SELECT now() AS now`) as { now: Date }[];

      return sweepUnclaimedConnections(tx, store, TENANT_A, clock[0]!.now);
    });

    expect(appSwept.connectionsRevoked).toBe(1);
    expect(await secretExists(failed.accessId)).toBe(false);
  });

  test("L4: the revocation decides after the lock; the database refuses a claimed or young one anyway", async () => {
    const claimed = await seedPage(TENANT_A, "900", "3 days");

    await getAdminSql()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status, connection_id)
      VALUES (${TENANT_A}, 'facebook', 'page', '900', 'Page', 'oauth2',
              'connected', ${claimed.connectionId})
    `;

    // Selected before the account existed, decided after: skipped.
    const outcome = await asRole(TENANT_A, async (tx) => {
      const clock = (await tx`SELECT now() AS now`) as { now: Date }[];

      return revokeUnclaimedConnection(
        tx,
        TENANT_A,
        claimed.connectionId,
        clock[0]!.now,
        { includeFailed: false }
      );
    });

    expect(outcome).toBe("skipped");

    const young = await seedPage(TENANT_A, "901", "1 hour");

    for (const id of [claimed.connectionId, young.connectionId]) {
      expect(
        await sqlState(() =>
          asRole(
            TENANT_A,
            (tx) => tx`
            WITH erased AS (
              DELETE FROM awcms_channel_secrets WHERE id IN (
                SELECT access_secret_id FROM awcms_channel_provider_connections
                WHERE id = ${id}) RETURNING id)
            UPDATE awcms_channel_provider_connections
            SET grant_state = 'revoked', revoked_at = now(),
                access_secret_id = NULL, version = version + 1, updated_at = now()
            WHERE id = ${id}
          `
          )
        )
      ).toBe("23514");
    }
  });

  describe("security audit follow-ups of PR #1638", () => {
    test("L1: a Facebook hand-off is never activated as a grant (the user token) nor given a refresh token", async () => {
      const handoff = await seedHandoff(TENANT_A, ACTOR_A);

      await getAdminSql()`DELETE FROM awcms_channel_secrets WHERE id = ${handoff.codeId}`;

      expect(
        await sqlState(() =>
          asRole(TENANT_A, async (tx) => {
            const token = await store.put(tx, {
              tenantId: TENANT_A,
              purpose: "provider_access_token",
              plaintext: FAKE_LONG_USER_TOKEN,
              createdBy: null
            });

            await tx`
              UPDATE awcms_channel_provider_connections
              SET grant_state = 'active', access_secret_id = ${token.secretId},
                  issued_at = now(),
                  scope_list_hash = 'sha256:' || encode(sha256(''::bytea), 'hex'),
                  version = version + 1, updated_at = now()
              WHERE id = ${handoff.connectionId}`;
          })
        )
      ).toBe("23514");

      const page = await seedPage(TENANT_A, "4242", "1 hour");

      expect(
        await sqlState(() =>
          asRole(TENANT_A, async (tx) => {
            const token = await store.put(tx, {
              tenantId: TENANT_A,
              purpose: "provider_refresh_token",
              plaintext: "R-user",
              createdBy: null
            });

            await tx`
              UPDATE awcms_channel_provider_connections
              SET refresh_secret_id = ${token.secretId},
                  version = version + 1, updated_at = now()
              WHERE id = ${page.connectionId}`;
          })
        )
      ).toBe("23514");
      expect(
        (await connectionsOf(TENANT_A)).find(
          (row) => row.id === handoff.connectionId
        )?.grant_state
      ).toBe("pending");
    });

    test("L1: the job refuses a `grant` for Facebook and `subjects` for another provider", async () => {
      const facebook = await seedHandoff(TENANT_A, ACTOR_A, {
        createdAgo: "3 minutes"
      });
      const youtube = await seedHandoff(TENANT_A, ACTOR_A, {
        provider: "youtube",
        createdAgo: "2 minutes"
      });
      const grantShaped = scripted("facebook", () => ({
        outcome: "grant",
        accessToken: FAKE_LONG_USER_TOKEN,
        refreshToken: "R-user-0000000000000000",
        expiresAt: null,
        refreshExpiresAt: null,
        grantedScopes: ["pages_manage_posts"],
        externalSubjectId: "subject-this-provider-does-not-bind"
      }));
      const subjectShaped = scripted("youtube", () => ({
        outcome: "subjects",
        subjects: [
          {
            externalSubjectId: "UC1",
            accessToken: "ya29-subject-000000000001",
            expiresAt: null
          }
        ],
        grantedScopes: []
      }));

      const summary = await runJob([grantShaped, subjectShaped]);

      expect(summary.totals).toMatchObject({
        claimed: 2,
        failed: 2,
        errors: 0
      });

      const rows = await connectionsOf(TENANT_A);

      expect(rows.map((row) => [row.id, row.grant_state])).toEqual([
        [facebook.connectionId, "failed"],
        [youtube.connectionId, "failed"]
      ]);
      expect(await allPlaintexts(TENANT_A)).toEqual([]);
      expect(
        (await auditOf(TENANT_A)).map((row) => row.attributes.code)
      ).toEqual(["EXCHANGE_SHAPE_REFUSED", "EXCHANGE_SHAPE_REFUSED"]);
    });

    test("L3: the role sees no WhatsApp account's connection binding", async () => {
      const wa = (await getAdminSql()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${TENANT_A}, 'whatsapp_cloud', 'api_token', 'pending')
        RETURNING id
      `) as { id: string }[];

      await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${TENANT_A}, 'whatsapp_cloud', 'phone_number', 'wa-1473',
                'wa', 'api_token', 'connected', ${wa[0]!.id})
      `;

      const page = await seedPage(TENANT_A, "4343", "3 days");

      await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${TENANT_A}, 'facebook', 'page', '4343', 'Page', 'oauth2',
                'connected', ${page.connectionId})
      `;

      const seen = await asRole(TENANT_A, async (tx) =>
        (
          (await tx`SELECT connection_id FROM awcms_channel_accounts`) as {
            connection_id: string;
          }[]
        ).map((row) => row.connection_id)
      );

      expect(seen).toEqual([page.connectionId]);
    });

    test("L4: one unclaimed row that cannot be revoked is skipped, audited and counted; the others are revoked", async () => {
      // A Page connection whose refresh column names an ACCESS token (written
      // by a broader role): the token role cannot see it to erase it, so its
      // revocation must fail, alone.
      const misfiled = await putSecret(TENANT_A, "provider_access_token", "x1");
      const bad = await seedPage(TENANT_A, "5000", "5 days");

      await getAdminSql()`
        UPDATE awcms_channel_provider_connections SET refresh_secret_id = ${misfiled}
        WHERE id = ${bad.connectionId}
      `;

      const good = [
        await seedPage(TENANT_A, "5001", "4 days"),
        await seedPage(TENANT_A, "5002", "3 days")
      ];
      const summary = await runJob([], { unclaimedSweepLimit: 10 });

      expect(summary.failedTenants).toBe(0);
      expect(summary.totals.connectionsRevoked).toBe(2);
      expect(summary.totals.errors).toBe(1);

      const rows = await connectionsOf(TENANT_A);
      const stateOf = (id: string) =>
        rows.find((row) => row.id === id)?.grant_state;

      expect(stateOf(bad.connectionId)).toBe("active");
      expect(await secretExists(bad.accessId)).toBe(true);

      for (const page of good) {
        expect(stateOf(page.connectionId)).toBe("revoked");
        expect(await secretExists(page.accessId)).toBe(false);
      }

      expect(
        (await auditOf(TENANT_A))
          .filter(
            (row) =>
              row.action ===
              "channel_accounts.connection.unclaimed_revoke_failed"
          )
          .map((row) => row.resource_id)
      ).toEqual([bad.connectionId]);
    });
  });

  describe("what the role must not write is refused, on a real login", () => {
    /** A claimed hand-off (code gone) whose Page rows the role may derive. */
    async function claimedHandoff() {
      const handoff = await seedHandoff(TENANT_A, ACTOR_A);

      await getAdminSql()`DELETE FROM awcms_channel_secrets WHERE id = ${handoff.codeId}`;

      const state = (await getAdminSql()`
        SELECT oauth_state_id FROM awcms_channel_provider_connections
        WHERE id = ${handoff.connectionId}
      `) as { oauth_state_id: string }[];

      return { ...handoff, stateId: state[0]!.oauth_state_id };
    }

    const HASH_EMPTY = "'sha256:' || encode(sha256(''::bytea), 'hex')";

    /** INSERT a Page connection as the role with a token stored in the same transaction. */
    const derive = (
      stateId: string,
      overrides: {
        provider?: string;
        subject?: string;
        token?: string | null;
        scopes?: string;
      } = {}
    ) =>
      asRole(TENANT_A, async (tx) => {
        const token =
          overrides.token !== undefined
            ? overrides.token
            : (
                await store.put(tx, {
                  tenantId: TENANT_A,
                  purpose: "provider_access_token",
                  plaintext: "EAApage-derived",
                  createdBy: null
                })
              ).secretId;

        await tx.unsafe(
          `INSERT INTO awcms_channel_provider_connections
             (tenant_id, provider, auth_mode, grant_state, issued_at,
              access_secret_id, oauth_state_id, connected_by,
              external_subject_id, granted_scopes, scope_list_hash)
           VALUES ($1, $2, 'oauth2', 'active', now(), $3, $4, $5, $6, ${overrides.scopes ?? "'{}'"}, ${HASH_EMPTY})`,
          [
            TENANT_A,
            overrides.provider ?? "facebook",
            token,
            stateId,
            ACTOR_A,
            overrides.subject ?? "1001"
          ]
        );
      });

    test("a Page connection is derived only from a claimed hand-off, once per Page, at most 50", async () => {
      // The positive control: a claimed hand-off admits one Page.
      const claimed = await claimedHandoff();

      expect(await sqlState(() => derive(claimed.stateId))).toBeNull();

      // Same Page twice under one grant.
      expect(await sqlState(() => derive(claimed.stateId))).toBe("23514");

      // An unclaimed hand-off (its code still there).
      const unclaimed = await seedHandoff(TENANT_A, ACTOR_A);
      const unclaimedState = (await getAdminSql()`
        SELECT oauth_state_id FROM awcms_channel_provider_connections
        WHERE id = ${unclaimed.connectionId}
      `) as { oauth_state_id: string }[];

      expect(
        await sqlState(() => derive(unclaimedState[0]!.oauth_state_id))
      ).toBe("23514");

      // Another provider (the guard fires before the policy's WITH CHECK, and
      // both refuse it), a stale token, a wider scope.
      expect(
        await sqlState(() =>
          derive(claimed.stateId, { provider: "instagram", subject: "2" })
        )
      ).toBe("23514");

      const stale = await putSecret(TENANT_A, "provider_access_token", "old");

      expect(
        await sqlState(() =>
          derive(claimed.stateId, { token: stale, subject: "3" })
        )
      ).toBe("23514");
      expect(
        await sqlState(() =>
          derive(claimed.stateId, {
            subject: "4",
            scopes: "ARRAY['ads_management']"
          })
        )
      ).toBe("23514");

      // A refresh token on a Page row: no column grant.
      expect(
        await sqlState(() =>
          asRole(
            TENANT_A,
            (tx) => tx`
            INSERT INTO awcms_channel_provider_connections
              (tenant_id, provider, auth_mode, grant_state, refresh_secret_id,
               oauth_state_id, external_subject_id)
            VALUES (${TENANT_A}, 'facebook', 'oauth2', 'active', ${stale},
                    ${claimed.stateId}, '5')`
          )
        )
      ).toBe("42501");

      // The 50-Page bound: 49 more are admitted, the 51st is refused.
      await asRole(TENANT_A, async (tx) => {
        for (let i = 0; i < 49; i += 1) {
          const token = await store.put(tx, {
            tenantId: TENANT_A,
            purpose: "provider_access_token",
            plaintext: `EAApage-${i}`,
            createdBy: null
          });

          await tx.unsafe(
            `INSERT INTO awcms_channel_provider_connections
               (tenant_id, provider, auth_mode, grant_state, issued_at,
                access_secret_id, oauth_state_id, connected_by,
                external_subject_id, scope_list_hash)
             VALUES ($1, 'facebook', 'oauth2', 'active', now(), $2, $3, $4, $5, ${HASH_EMPTY})`,
            [
              TENANT_A,
              token.secretId,
              claimed.stateId,
              ACTOR_A,
              String(6000 + i)
            ]
          );
        }
      });

      expect(
        await sqlState(() => derive(claimed.stateId, { subject: "7777" }))
      ).toBe("23514");
    });

    test("a hand-off closes only with a Page derived in the same transaction", async () => {
      const claimed = await claimedHandoff();
      const close = (tx: Bun.TransactionSQL) => tx`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'revoked', revoked_at = now(),
            version = version + 1, updated_at = now()
        WHERE id = ${claimed.connectionId}
      `;

      expect(await sqlState(() => asRole(TENANT_A, close))).toBe("23514");

      // A Page derived in an EARLIER transaction does not count.
      await derive(claimed.stateId);
      expect(await sqlState(() => asRole(TENANT_A, close))).toBe("23514");
    });

    test("a token left without a connection is refused at commit (S1 audit L7)", async () => {
      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            store.put(tx, {
              tenantId: TENANT_A,
              purpose: "provider_access_token",
              plaintext: "EAAorphan",
              createdBy: null
            })
          )
        )
      ).toBe("23514");
      expect(
        (
          (await getAdminSql()`
            SELECT 1 FROM awcms_channel_secrets WHERE tenant_id = ${TENANT_A}
              AND purpose = 'provider_access_token'`) as unknown[]
        ).length
      ).toBe(0);
    });

    test("audit rows carry only the closed values; account ids stay unreadable", async () => {
      // sql/830 (Issue #1778, audit L2): a row names a connection of its own
      // tenant and provider, so these well-formed rows name a real one and
      // only their CONTENT decides. sql/900 (Issue #1839): the actions that
      // move a state also need THIS transaction to have written the
      // connection, which a row seeded earlier never satisfies, so the content
      // is probed with `unclaimed_revoke_failed` (the state did not move; it
      // names an `active` or `expired` connection, sql/831).
      const page = await seedPage(TENANT_A, "audit-1778", "1 hour", "active");
      const insert = (
        action: string,
        severity: string,
        message: string,
        attributes: unknown
      ) =>
        asRole(
          TENANT_A,
          (tx) => tx`
          INSERT INTO awcms_audit_events
            (tenant_id, module_key, action, resource_type, resource_id,
             severity, message, attributes)
          VALUES (${TENANT_A}, 'channel_accounts', ${action},
                  'channel_provider_connection', ${page.connectionId},
                  ${severity}, ${message}, ${attributes}::jsonb)`
        );
      const failedMessage =
        "An unclaimed provider connection could not be revoked; the next sweep retries it.";

      expect(
        await sqlState(() =>
          insert(
            "channel_accounts.connection.unclaimed_revoke_failed",
            "warning",
            failedMessage,
            {
              provider: "facebook",
              code: "FB_CODE_EXCHANGE_REFUSED"
            }
          )
        )
      ).toBeNull();

      for (const [label, args] of [
        [
          "provider text in the code",
          [
            "channel_accounts.connection.unclaimed_revoke_failed",
            "warning",
            failedMessage,
            { code: "invalid code AQ-123" }
          ]
        ],
        [
          "an extra attribute",
          [
            "channel_accounts.connection.unclaimed_revoke_failed",
            "warning",
            failedMessage,
            { token: "EAA" }
          ]
        ],
        [
          "a free message",
          [
            "channel_accounts.connection.unclaimed_revoke_failed",
            "warning",
            "EAA token leaked",
            {}
          ]
        ],
        [
          "another action",
          ["channel_accounts.account.delete", "warning", failedMessage, {}]
        ]
      ] as const) {
        expect(
          await sqlState(() =>
            insert(args[0], args[1], args[2], args[3] as unknown)
          ),
          label
        ).toBe("42501");
      }

      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) => tx`SELECT id FROM awcms_channel_accounts`)
        )
      ).toBe("42501");
    });
  });

  test("the dispatcher's view is unchanged, and readiness and the probe pass", async () => {
    expect(await probeSocialDispatchSecretVisibility(getAdminSql())).toEqual({
      ran: true
    });
    expect(await probeSocialTokenRole(getAdminSql())).toEqual({
      ran: true,
      findings: []
    });

    const result = await checkWorkerSetupRoleGrants();

    expect(result.status, result.evidence).toBe("pass");
  });

  describe("readiness pins every sql/482 control exactly (mutations FAIL, restore passes)", () => {
    const policyHead = (name: string) => `CREATE POLICY ${name}\n`;
    const policyMutations: [
      string,
      string,
      string,
      (text: string) => string
    ][] = [
      [
        "connection insert: another provider admitted",
        "awcms_channel_provider_connections",
        "awcms_channel_provider_connections_social_token_insert",
        (text) =>
          text.replace(
            "provider = 'facebook'",
            "provider IN ('facebook', 'instagram')"
          )
      ],
      [
        "account read: `true`",
        "awcms_channel_accounts",
        "awcms_channel_accounts_social_token_read",
        (text) =>
          text.replace(
            "USING (\n    connection_id IS NOT NULL",
            "USING (\n    true OR connection_id IS NOT NULL"
          )
      ],
      [
        "account read: the provider bound dropped (L3)",
        "awcms_channel_accounts",
        "awcms_channel_accounts_social_token_read",
        (text) =>
          text.replace(
            "connection_id IS NOT NULL\n    AND provider IN (\n      'facebook', 'instagram', 'threads', 'tiktok', 'youtube', 'linkedin'\n    )",
            "connection_id IS NOT NULL"
          )
      ],
      [
        "audit insert: a free attribute admitted",
        "awcms_audit_events",
        "awcms_audit_events_social_token_insert",
        (text) =>
          text.replace(
            "ARRAY['provider', 'code', 'derivedConnections']",
            "ARRAY['provider', 'code', 'derivedConnections', 'token']"
          )
      ]
    ];

    for (const [label, table, name, widen] of policyMutations) {
      test(`readiness FAILS with ${label}`, async () => {
        const original = await s2Statement(policyHead(name), "\n  );");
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

    const mutations: [string, string, string][] = [
      [
        "the derivation guard disabled",
        "ALTER TABLE awcms_channel_provider_connections DISABLE TRIGGER awcms_channel_provider_connections_social_token_insert_guard",
        "ALTER TABLE awcms_channel_provider_connections ENABLE TRIGGER awcms_channel_provider_connections_social_token_insert_guard"
      ],
      [
        "an unreviewed BEFORE INSERT trigger on the connections",
        "CREATE TRIGGER awcms_channel_provider_connections_zz_extra_insert BEFORE INSERT ON awcms_channel_provider_connections FOR EACH ROW EXECUTE FUNCTION awcms_channel_provider_connections_social_token_insert_guard()",
        "DROP TRIGGER awcms_channel_provider_connections_zz_extra_insert ON awcms_channel_provider_connections"
      ],
      [
        "the orphan check renamed away (L7)",
        "ALTER TRIGGER awcms_channel_secrets_social_token_referenced ON awcms_channel_secrets RENAME TO awcms_channel_secrets_social_token_referenced_off",
        "ALTER TRIGGER awcms_channel_secrets_social_token_referenced_off ON awcms_channel_secrets RENAME TO awcms_channel_secrets_social_token_referenced"
      ],
      [
        "the orphan check disabled (L7)",
        "ALTER TABLE awcms_channel_secrets DISABLE TRIGGER awcms_channel_secrets_social_token_referenced",
        "ALTER TABLE awcms_channel_secrets ENABLE TRIGGER awcms_channel_secrets_social_token_referenced"
      ],
      [
        "an account id read granted",
        `GRANT SELECT (external_id) ON awcms_channel_accounts TO ${ROLE}`,
        `REVOKE SELECT (external_id) ON awcms_channel_accounts FROM ${ROLE}`
      ],
      [
        "a refresh pointer INSERT granted",
        `GRANT INSERT (refresh_secret_id) ON awcms_channel_provider_connections TO ${ROLE}`,
        `REVOKE INSERT (refresh_secret_id) ON awcms_channel_provider_connections FROM ${ROLE}`
      ]
    ];

    for (const [label, mutate, restore] of mutations) {
      test(`readiness FAILS with ${label}`, async () => {
        const outcome = await readinessAround(mutate, restore);

        expect(outcome.broken.status, label).toBe("fail");
        expect(outcome.restored, `${label} restored`).toBe("pass");
      });
    }

    test("a hollowed derivation guard FAILS by the pin AND by the probe", async () => {
      const create = await s2Statement(
        "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_insert_guard()",
        "$function$;"
      );
      const hollow = `CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_insert_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp
AS $function$ BEGIN RETURN NEW; END; $function$;`;
      const outcome = await readinessAround(hollow, create);

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_provider_connections_social_token_insert_guard"
      );
      expect(outcome.probeFindings.join(" ")).toContain(
        "derive a Page connection without a claimed hand-off"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("the unclaimed branch hollowed (claims and age ignored) FAILS by the pin AND by the probe", async () => {
      const create = await s2Statement(
        "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()",
        "$function$;"
      );
      const weakened = create
        .replace("OR OLD.created_at >= now() - interval '24 hours'\n", "\n")
        .replace(
          "       OR EXISTS (\n         SELECT 1 FROM awcms_channel_accounts a",
          "       OR false AND EXISTS (\n         SELECT 1 FROM awcms_channel_accounts a"
        );

      expect(weakened).not.toBe(create);

      const outcome = await readinessAround(weakened, create);
      const joined = outcome.probeFindings.join(" | ");

      expect(outcome.broken.status).toBe("fail");
      expect(joined).toContain(
        "revoke a Page connection younger than 24 hours"
      );
      expect(joined).toContain("revoke a Page connection an account claims");
      expect(outcome.restored).toBe("pass");
    });

    test("the orphan check hollowed FAILS by the pin AND by the probe", async () => {
      const create = await s2Statement(
        "CREATE OR REPLACE FUNCTION awcms_channel_secrets_social_token_referenced()",
        "$function$;"
      );
      const hollow = `CREATE OR REPLACE FUNCTION awcms_channel_secrets_social_token_referenced()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp
AS $function$ BEGIN RETURN NULL; END; $function$;`;
      const outcome = await readinessAround(hollow, create);

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.probeFindings.join(" ")).toContain(
        "leave a token it stored without a connection"
      );
      expect(outcome.restored).toBe("pass");
    });
  });

  describe("ADR-0174 S4: exchange outcome metrics", () => {
    afterEach(() => resetMetricsPortForTests());

    const exchangeCounters = (
      port: ReturnType<typeof createInMemoryMetricsPort>
    ) =>
      Object.fromEntries(
        Object.entries(port.getSnapshot().counters).filter(([key]) =>
          key.startsWith("channel_token_exchange_total")
        )
      );
    const series = (provider: string, outcome: string) =>
      `channel_token_exchange_total{outcome=${outcome},provider=${provider}}`;

    test("an orphan, a refusal and a derivation are each counted once, under the closed provider label only", async () => {
      const port = createInMemoryMetricsPort();

      setMetricsPort(port);

      // A crashed run's claim: failed as an orphan, never exchanged.
      const orphan = await seedHandoff(TENANT_A, ACTOR_A);

      await getAdminSql()`DELETE FROM awcms_channel_secrets WHERE id = ${orphan.codeId}`;

      const refused = await seedHandoff(TENANT_A, ACTOR_A, {
        createdAgo: "2 minutes"
      });
      const never = scripted("facebook", () => ({
        outcome: "failed",
        code: "FB_CODE_EXCHANGE_REFUSED",
        unknown: false
      }));

      await runJob([never]);

      expect(exchangeCounters(port)).toEqual({
        [series("facebook", "orphan_failed")]: 1,
        [series("facebook", "failed")]: 1
      });

      await seedHandoff(TENANT_A, ACTOR_A);

      const graph = fakeFacebookGraph({
        pages: [
          { id: "2001", accessToken: "EAApageTOKEN-m1-0000000001" },
          { id: "2002", accessToken: "EAApageTOKEN-m2-0000000002" }
        ],
        permissions: ["pages_manage_posts"]
      });

      await runJob([
        createFacebookTokenExchanger({
          appId: "123456",
          appSecret: "fixture-app-secret",
          http: graph.http
        })
      ]);

      expect(exchangeCounters(port)).toEqual({
        [series("facebook", "orphan_failed")]: 1,
        [series("facebook", "failed")]: 1,
        [series("facebook", "derived")]: 2
      });

      // Nothing that identifies a tenant, a connection or a failure code.
      const everything = JSON.stringify(port.getSnapshot());

      for (const forbidden of [
        TENANT_A,
        refused.connectionId,
        orphan.connectionId,
        "FB_CODE_EXCHANGE_REFUSED",
        "EAApageTOKEN"
      ]) {
        expect(everything).not.toContain(forbidden);
      }
    });
  });
});
