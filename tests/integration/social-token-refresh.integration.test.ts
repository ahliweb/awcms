/**
 * ADR-0174 slice S3 (Issue #1473): the token-refresh job
 * (`social-publishing:token-refresh`) and what sql/670 lets the token role
 * `awcms_social_token` write, proven on a REAL login as that role:
 *
 *   * a refresh swaps the tokens atomically (the new stored, the pointer moved
 *     and the old ciphertext deleted in ONE statement, no orphan), keeps the
 *     stored refresh token unless the provider ROTATED it, and resets the
 *     lease and the failure count;
 *   * selection is SQL-only and never starves: only `active` connections of a
 *     composed provider inside the window with a free lease, nearest expiry
 *     first, every connection reached above the per-run limit, ineligible rows
 *     never occupy the batch, each attempted at most once per run;
 *   * a failure backs off by the retry interval, audits closed values only, and
 *     ends the grant after enough attempts to cover the window or at once when
 *     permanent; the role never touches an account;
 *   * the per-provider scope allow-list (audit L4) refuses a widened, reduced
 *     or disallowed scope set and the new token is never stored;
 *   * a lost answer of a rotating refresher is retried once, then ends the
 *     grant; an open circuit breaker leases nothing; a stale lease stores
 *     nothing; one bad connection or tenant never stops the others;
 *   * what the role must NOT write is refused (a pointer move without the
 *     lease, a refresh row carrying text), and readiness pins each new control
 *     exactly (mutation FAILS, restore passes).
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
import {
  resetDatabaseCircuitBreakerForTests,
  resetProviderCircuitBreakersForTests
} from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createInMemoryMetricsPort } from "../../src/lib/observability/in-memory-metrics-port";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../../src/lib/observability/metrics-port";
import {
  formatTokenHealthLine,
  probeTokenExpiryBuckets,
  type TokenExpiryCounts
} from "../../src/modules/channel-accounts/application/token-metrics";
import {
  TOKEN_EXPIRY_BUCKETS,
  tokenExpiryBucket
} from "../../src/modules/channel-accounts/domain/channel-token-status";
import {
  acquireRefreshLease,
  completeRefresh,
  failRefresh
} from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  SecretStoreError,
  type SecretStorePort
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import type {
  ChannelTokenRefresher,
  TokenRefreshInput,
  TokenRefreshResult
} from "../../src/modules/channel-accounts/domain/channel-token-refresh";
import {
  checkWorkerSetupRoleGrants,
  probeSocialDispatchSecretVisibility
} from "../../scripts/security-readiness";
import { probeSocialTokenRole } from "../../scripts/lib/social-token-probe";
import {
  runTokenRefreshJob,
  tokenRefreshExitCode
} from "../../scripts/social-publishing-token-refresh";

const TENANT_A = "a1473c03-0000-4000-8000-00000000000a";
const TENANT_B = "a1473c03-0000-4000-8000-00000000000b";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1473s3-fixture-password";
const S3_FILE = "sql/830_awcms_social_token_refresh_hardening.sql";
// sql/831 (Issue #1825) re-creates the audit insert policy; its text is current.
// sql/900 re-creates the audit policy again (Issue #1839): its text is the latest.
const S4_FILE = "sql/900_awcms_social_token_audit_transition_binding.sql";
// sql/1111 (Issue #2358) re-creates the transition guard; its text is the latest.
const S5_FILE = "sql/1111_awcms_channel_authorization_end.sql";
const CORRELATION = "a1473c03-0000-4000-8000-0000000000cc";
const NEW_ACCESS = "NEWaccessTOKEN-0000000000000001";
const NEW_REFRESH = "NEWrefreshTOKEN-000000000000002";
const OLD_ACCESS = "OLDaccessTOKEN-0000000000000001";
const OLD_REFRESH = "OLDrefreshTOKEN-000000000000002";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 7) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(31)}`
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

// The table owner: `awcms_app` selects no ciphertext since sql/1340.
async function plaintextOf(
  tenantId: string,
  secretId: string,
  purpose: string
): Promise<string> {
  return withTenantOrThrow(getOwnerSql(), tenantId, (tx) =>
    store.resolve(tx, { tenantId, secretId, purpose: purpose as never })
  );
}

type Live = { id: string; accessId: string; refreshId: string | null };

/** A live connection as an activated grant leaves it; expiry aged by the DATABASE clock. */
async function seedLive(
  tenantId: string,
  options: {
    provider?: string;
    expiresIn?: string | null;
    scopes?: string[];
    refresh?: boolean;
    state?: string;
    leaseIn?: string | null;
    subject?: string | null;
  } = {}
): Promise<Live> {
  const provider = options.provider ?? "youtube";
  const accessId = await putSecret(
    tenantId,
    "provider_access_token",
    OLD_ACCESS
  );
  const refreshId =
    options.refresh === false
      ? null
      : await putSecret(tenantId, "provider_refresh_token", OLD_REFRESH);
  const expiresIn =
    options.expiresIn === undefined ? "2 days" : options.expiresIn;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, granted_scopes,
       scope_list_hash, issued_at, expires_at, access_secret_id,
       refresh_secret_id, refresh_lease_until, external_subject_id)
    VALUES (${tenantId}, ${provider}, 'oauth2', ${options.state ?? "active"},
            ${getAdminSql().array(options.scopes ?? ["scope_a"], "text")},
            'sha256:fixture', now() - interval '30 days',
            CASE WHEN ${expiresIn}::text IS NULL THEN NULL
                 ELSE now() + ${expiresIn}::interval END,
            ${accessId}, ${refreshId},
            CASE WHEN ${options.leaseIn ?? null}::text IS NULL THEN NULL
                 ELSE now() + ${options.leaseIn ?? null}::interval END,
            ${options.subject ?? null})
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, accessId, refreshId };
}

async function connection(id: string) {
  return (
    (await getAdminSql()`
      SELECT id, grant_state, access_secret_id, refresh_secret_id,
             refresh_failure_count, version, granted_scopes,
             expires_at > now() + interval '30 minutes' AS expires_later,
             refresh_lease_until,
             extract(epoch FROM (refresh_lease_until - now())) AS lease_seconds
      FROM awcms_channel_provider_connections WHERE id = ${id}
    `) as {
      id: string;
      grant_state: string;
      access_secret_id: string | null;
      refresh_secret_id: string | null;
      refresh_failure_count: number;
      version: number;
      granted_scopes: string[];
      expires_later: boolean;
      refresh_lease_until: Date | null;
      lease_seconds: string | null;
    }[]
  )[0]!;
}

async function secretCount(tenantId: string): Promise<number> {
  return (
    (await getAdminSql()`
      SELECT count(*)::int AS n FROM awcms_channel_secrets
      WHERE tenant_id = ${tenantId}
    `) as { n: number }[]
  )[0]!.n;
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

/** Lets a connection in a failure back-off be selected again (the DATABASE clock). */
async function endBackoff(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_channel_provider_connections
    SET refresh_lease_until = now() - interval '1 second'
    WHERE id = ${id}
  `;
}

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT_A, "stk1473s3-a"],
    [TENANT_B, "stk1473s3-b"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }
}

type ScriptedRefresher = ChannelTokenRefresher & {
  calls: TokenRefreshInput[];
};

function refresher(
  answer: (
    input: TokenRefreshInput,
    call: number
  ) => TokenRefreshResult | Promise<TokenRefreshResult>,
  options: Partial<
    Pick<
      ChannelTokenRefresher,
      | "provider"
      | "allowedScopes"
      | "failureCodes"
      | "rotatesRefreshToken"
      | "windowSeconds"
      | "retrySeconds"
    >
  > = {}
): ScriptedRefresher {
  const calls: TokenRefreshInput[] = [];

  return {
    provider: options.provider ?? "youtube",
    allowedScopes: options.allowedScopes ?? ["scope_a", "scope_b"],
    failureCodes: options.failureCodes ?? [
      "INVALID_GRANT",
      "PROVIDER_REFUSED",
      "PROVIDER_UNAVAILABLE",
      "TIMEOUT"
    ],
    rotatesRefreshToken: options.rotatesRefreshToken ?? false,
    windowSeconds: options.windowSeconds,
    retrySeconds: options.retrySeconds,
    calls,
    async refresh(input) {
      calls.push(input);

      return answer(input, calls.length);
    }
  };
}

const ok = (
  extra: Partial<Extract<TokenRefreshResult, { outcome: "refreshed" }>> = {}
): TokenRefreshResult => ({
  outcome: "refreshed",
  accessToken: NEW_ACCESS,
  refreshToken: null,
  expiresAt: new Date(Date.now() + 3600_000),
  grantedScopes: null,
  ...extra
});

const failed = (
  code: string,
  extra: { permanent?: boolean; unknown?: boolean } = {}
): TokenRefreshResult => ({
  outcome: "failed",
  code,
  permanent: extra.permanent ?? false,
  unknown: extra.unknown ?? false
});

const runJob = (
  refreshers: readonly ChannelTokenRefresher[],
  extra: {
    maxRefreshesPerTenant?: number;
    windowSeconds?: number;
    retrySeconds?: number;
    store?: SecretStorePort;
  } = {}
) =>
  runTokenRefreshJob(roleLogin!, {
    refreshers,
    correlationId: CORRELATION,
    store: extra.store ?? store,
    maxRefreshesPerTenant: extra.maxRefreshesPerTenant,
    windowSeconds: extra.windowSeconds,
    retrySeconds: extra.retrySeconds
  });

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

/** The statement starting at `head` and ending at `end` in the current text (sql/830). */
async function s3Statement(head: string, end: string): Promise<string> {
  // sql/831 re-creates the audit policy; its text wins where it has the statement.
  for (const file of [S5_FILE, S4_FILE, S3_FILE]) {
    const text = await Bun.file(file).text();
    const from = text.indexOf(head);
    const to = text.indexOf(end, from);

    if (from >= 0 && to >= 0) return text.slice(from, to + end.length);
  }

  throw new Error(`no ${head} in ${S5_FILE}, ${S4_FILE} or ${S3_FILE}`);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("ADR-0174 S3: the token-refresh job as awcms_social_token", () => {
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
    resetProviderCircuitBreakersForTests();
  });

  describe("the swap", () => {
    test("a refresh stores the new token, deletes the old ciphertext, keeps the refresh token and releases the lease", async () => {
      const live = await seedLive(TENANT_A);
      const youtube = refresher(() => ok());
      const summary = await runJob([youtube]);

      expect(summary.failedTenants).toBe(0);
      expect(summary.totals).toMatchObject({
        attempted: 1,
        refreshed: 1,
        failed: 0,
        errors: 0
      });
      expect(youtube.calls).toHaveLength(1);
      // The refresher received the CURRENT tokens, in memory.
      expect(youtube.calls[0]).toMatchObject({
        tenantId: TENANT_A,
        connectionId: live.id,
        accessToken: OLD_ACCESS,
        refreshToken: OLD_REFRESH,
        grantedScopes: ["scope_a"]
      });

      const after = await connection(live.id);

      expect(after).toMatchObject({
        grant_state: "active",
        refresh_failure_count: 0,
        refresh_lease_until: null,
        expires_later: true,
        refresh_secret_id: live.refreshId
      });
      expect(after.access_secret_id).not.toBe(live.accessId);
      expect(
        await plaintextOf(
          TENANT_A,
          after.access_secret_id!,
          "provider_access_token"
        )
      ).toBe(NEW_ACCESS);
      expect(
        await plaintextOf(TENANT_A, live.refreshId!, "provider_refresh_token")
      ).toBe(OLD_REFRESH);
      // The old ciphertext is gone, nothing is orphaned: access + refresh.
      expect(await secretExists(live.accessId)).toBe(false);
      expect(await secretCount(TENANT_A)).toBe(2);
    });

    test("a ROTATED refresh token replaces the old one in the same swap", async () => {
      const live = await seedLive(TENANT_A);

      await runJob([
        refresher(() => ok({ refreshToken: NEW_REFRESH }), {
          rotatesRefreshToken: true
        })
      ]);

      const after = await connection(live.id);

      expect(after.refresh_secret_id).not.toBe(live.refreshId);
      expect(
        await plaintextOf(
          TENANT_A,
          after.refresh_secret_id!,
          "provider_refresh_token"
        )
      ).toBe(NEW_REFRESH);
      expect(await secretExists(live.refreshId!)).toBe(false);
      expect(await secretExists(live.accessId)).toBe(false);
      expect(await secretCount(TENANT_A)).toBe(2);
    });

    test("no secret value reaches the audit, the connection row or the job's summary", async () => {
      const live = await seedLive(TENANT_A);
      const summary = await runJob([
        refresher(() => failed("PROVIDER_REFUSED"))
      ]);
      const everything = JSON.stringify([
        summary,
        await auditOf(TENANT_A),
        await connection(live.id)
      ]);

      for (const secret of [OLD_ACCESS, OLD_REFRESH, NEW_ACCESS, NEW_REFRESH]) {
        expect(everything).not.toContain(secret);
      }
    });

    test("a stale lease stores nothing: the connection changed under the refresher", async () => {
      const live = await seedLive(TENANT_A);
      const meddling = refresher(async () => {
        // An operator action moves the connection while the provider is called.
        await getAdminSql()`
          UPDATE awcms_channel_provider_connections
          SET version = version + 1 WHERE id = ${live.id}
        `;

        return ok();
      });
      const summary = await runJob([meddling]);

      expect(summary.totals).toMatchObject({
        attempted: 1,
        refreshed: 0,
        leaseLost: 1
      });
      expect((await connection(live.id)).access_secret_id).toBe(live.accessId);
      expect(await secretCount(TENANT_A)).toBe(2);
    });

    test("completeRefresh as the role needs the lease it took, and leaves no orphan", async () => {
      const live = await seedLive(TENANT_A);
      const lease = await asRole(TENANT_A, (tx) =>
        acquireRefreshLease(tx, TENANT_A, live.id, new Date())
      );

      expect(lease.acquired).toBe(true);

      const version = (lease as { leaseVersion: number }).leaseVersion;

      expect(
        await asRole(TENANT_A, (tx) =>
          completeRefresh(tx, store, TENANT_A, live.id, version - 1, {
            accessToken: NEW_ACCESS,
            refreshToken: null,
            expiresAt: new Date(Date.now() + 3600_000)
          })
        )
      ).toEqual({ outcome: "lease_lost" });
      expect(await secretCount(TENANT_A)).toBe(2);
      expect(
        await asRole(TENANT_A, (tx) =>
          completeRefresh(tx, store, TENANT_A, live.id, version, {
            accessToken: NEW_ACCESS,
            refreshToken: null,
            expiresAt: new Date(Date.now() + 3600_000)
          })
        )
      ).toEqual({ outcome: "refreshed" });
      expect(await secretCount(TENANT_A)).toBe(2);
      // Completed once: the lease cannot be reused.
      expect(
        await asRole(TENANT_A, (tx) =>
          completeRefresh(tx, store, TENANT_A, live.id, version, {
            accessToken: "AGAINaccessTOKEN-00000000000001",
            refreshToken: null,
            expiresAt: null
          })
        )
      ).toEqual({ outcome: "lease_lost" });
    });
  });

  describe("selection", () => {
    test("only active connections of a composed provider, inside the window, with a free lease", async () => {
      const due = await seedLive(TENANT_A, { expiresIn: "3 days" });
      const outside = await seedLive(TENANT_A, { expiresIn: "40 days" });
      const noExpiry = await seedLive(TENANT_A, { expiresIn: null });
      const leased = await seedLive(TENANT_A, {
        expiresIn: "1 day",
        leaseIn: "10 minutes"
      });
      const other = await seedLive(TENANT_A, {
        provider: "tiktok",
        expiresIn: "1 day"
      });
      const expired = await seedLive(TENANT_A, {
        expiresIn: "1 day",
        state: "expired"
      });
      const failedGrant = await seedLive(TENANT_A, {
        expiresIn: "1 day",
        state: "failed"
      });
      const whatsapp = await seedLive(TENANT_A, {
        provider: "whatsapp_cloud",
        expiresIn: "1 day"
      });
      const youtube = refresher(() => ok());
      const summary = await runJob([youtube]);

      expect(summary.totals.attempted).toBe(1);
      expect(youtube.calls.map((c) => c.connectionId)).toEqual([due.id]);

      for (const untouched of [
        outside,
        noExpiry,
        leased,
        other,
        expired,
        failedGrant,
        whatsapp
      ]) {
        expect((await connection(untouched.id)).access_secret_id).toBe(
          untouched.accessId
        );
      }
    });

    test("a connection a refresh left inside the window is attempted once per run, not again", async () => {
      await seedLive(TENANT_A);

      const youtube = refresher(() =>
        ok({ expiresAt: new Date(Date.now() + 60_000) })
      );

      await runJob([youtube]);

      expect(youtube.calls).toHaveLength(1);
    });

    test("nearest expiry first, and every connection is reached above the per-run limit", async () => {
      const lives: Live[] = [];

      for (const days of ["5 days", "1 day", "3 days", "2 days", "4 days"]) {
        lives.push(await seedLive(TENANT_A, { expiresIn: days }));
      }

      const byId = new Map(lives.map((l, i) => [l.id, i]));
      const order: number[] = [];
      const youtube = refresher((input) => {
        order.push(byId.get(input.connectionId)!);

        return ok({ expiresAt: new Date(Date.now() + 30 * 86_400_000) });
      });

      await runJob([youtube], { maxRefreshesPerTenant: 2 });
      // Nearest two first: 1 day (index 1), 2 days (index 3).
      expect(order).toEqual([1, 3]);

      await runJob([youtube], { maxRefreshesPerTenant: 2 });
      await runJob([youtube], { maxRefreshesPerTenant: 2 });

      expect(new Set(order)).toEqual(new Set([0, 1, 2, 3, 4]));
      expect(order).toHaveLength(5);
    });

    test("ineligible rows never occupy the batch: eligible ones are reached behind many that are not", async () => {
      for (let i = 0; i < 40; i += 1) {
        await seedLive(TENANT_A, { expiresIn: "100 days", refresh: false });
      }

      const due = [
        await seedLive(TENANT_A, { expiresIn: "13 days" }),
        await seedLive(TENANT_A, { expiresIn: "12 days" }),
        await seedLive(TENANT_A, { expiresIn: "11 days" })
      ];
      const youtube = refresher(() =>
        ok({ expiresAt: new Date(Date.now() + 90 * 86_400_000) })
      );

      await runJob([youtube], { maxRefreshesPerTenant: 3 });

      expect(youtube.calls.map((c) => c.connectionId).sort()).toEqual(
        due.map((l) => l.id).sort()
      );
    });

    test("two providers composed in one run each use their own window and never the other's token", async () => {
      const youtubeDue = await seedLive(TENANT_A, {
        provider: "youtube",
        expiresIn: "2 days"
      });
      const youtubeLater = await seedLive(TENANT_A, {
        provider: "youtube",
        expiresIn: "8 days"
      });
      const tiktokDue = await seedLive(TENANT_A, {
        provider: "tiktok",
        expiresIn: "6 days"
      });
      const tiktokLater = await seedLive(TENANT_A, {
        provider: "tiktok",
        expiresIn: "2 days"
      });
      const youtube = refresher(() => ok(), {
        provider: "youtube",
        windowSeconds: 3 * 86_400
      });
      const tiktok = refresher(() => ok(), {
        provider: "tiktok",
        windowSeconds: 7 * 86_400
      });
      const summary = await runJob([youtube, tiktok]);

      expect(summary.totals.refreshed).toBe(3);
      expect(youtube.calls.map((c) => c.connectionId)).toEqual([youtubeDue.id]);
      expect(tiktok.calls.map((c) => c.connectionId).sort()).toEqual(
        [tiktokDue.id, tiktokLater.id].sort()
      );
      expect((await connection(youtubeLater.id)).access_secret_id).toBe(
        youtubeLater.accessId
      );
    });

    test("a provider's own window overrides the job's", async () => {
      const live = await seedLive(TENANT_A, { expiresIn: "3 days" });
      const narrow = refresher(() => ok(), { windowSeconds: 3600 });

      await runJob([narrow]);
      expect(narrow.calls).toHaveLength(0);

      const wide = refresher(() => ok(), { windowSeconds: 5 * 86_400 });

      await runJob([wide]);
      expect(wide.calls.map((c) => c.connectionId)).toEqual([live.id]);
    });
  });

  describe("failure", () => {
    test("a retryable failure backs off by the retry interval and audits closed values only", async () => {
      const live = await seedLive(TENANT_A);
      const summary = await runJob(
        [refresher(() => failed("PROVIDER_UNAVAILABLE"))],
        { retrySeconds: 600 }
      );

      expect(summary.totals).toMatchObject({ attempted: 1, failed: 1 });

      const after = await connection(live.id);

      expect(after).toMatchObject({
        grant_state: "active",
        refresh_failure_count: 1,
        access_secret_id: live.accessId
      });
      expect(Number(after.lease_seconds)).toBeGreaterThan(540);
      expect(Number(after.lease_seconds)).toBeLessThan(660);

      const audit = await auditOf(TENANT_A);

      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: "channel_accounts.connection.refresh_failed",
        severity: "warning",
        resource_id: live.id,
        attributes: { provider: "youtube", code: "PROVIDER_UNAVAILABLE" }
      });

      // In back-off: the next run does not call the provider.
      const again = refresher(() => ok());

      await runJob([again]);
      expect(again.calls).toHaveLength(0);
    });

    // A grant WITH a refresh token gets seven days (ADR-0205); that is
    // tests/integration/channel-authorization-end.integration.test.ts.
    test("a grant without a refresh token survives as many attempts as cover its window, then ends", async () => {
      const live = await seedLive(TENANT_A, {
        expiresIn: "5 minutes",
        refresh: false
      });
      const youtube = refresher(() => failed("PROVIDER_UNAVAILABLE"));
      const options = { windowSeconds: 1200, retrySeconds: 120 };

      // maxRefreshFailures(1200, 120) = 10: more than the default of five.
      for (let attempt = 1; attempt <= 9; attempt += 1) {
        // Five failures in a row would open the provider breaker (its own test
        // is below); here each attempt is an hour apart, so it starts closed.
        resetProviderCircuitBreakersForTests();
        await runJob([youtube], options);
        expect((await connection(live.id)).grant_state).toBe("active");
        await endBackoff(live.id);
      }

      resetProviderCircuitBreakersForTests();
      await runJob([youtube], options);

      const after = await connection(live.id);

      expect(youtube.calls).toHaveLength(10);
      expect(after).toMatchObject({
        grant_state: "expired",
        refresh_failure_count: 10,
        refresh_lease_until: null
      });

      const audit = await auditOf(TENANT_A);

      expect(audit.at(-1)).toMatchObject({
        action: "channel_accounts.connection.reauthorisation_required",
        severity: "warning"
      });
    });

    test("a permanent failure ends the grant at once, leaves accounts alone and never retries", async () => {
      const live = await seedLive(TENANT_A, { subject: "chan-1" });

      await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${TENANT_A}, 'youtube', 'channel', 'chan-1', 'probe',
                'oauth2', 'connected', ${live.id})
      `;

      const youtube = refresher(() =>
        failed("INVALID_GRANT", { permanent: true })
      );
      const summary = await runJob([youtube]);

      expect(summary.totals).toMatchObject({
        attempted: 1,
        reauthorisationRequired: 1
      });
      expect((await connection(live.id)).grant_state).toBe("expired");
      // The role has no account write (sql/670 deliberately grants none).
      expect(
        (
          (await getAdminSql()`
            SELECT status FROM awcms_channel_accounts WHERE connection_id = ${live.id}
          `) as { status: string }[]
        )[0]!.status
      ).toBe("connected");
      expect((await auditOf(TENANT_A))[0]).toMatchObject({
        action: "channel_accounts.connection.reauthorisation_required",
        attributes: { provider: "youtube", code: "INVALID_GRANT" }
      });

      await runJob([youtube]);
      expect(youtube.calls).toHaveLength(1);
    });

    test("a code outside the closed vocabulary is replaced, never audited as given", async () => {
      await seedLive(TENANT_A);
      await runJob([
        refresher(() => failed("invalid token EAAGsecretvalue 123"))
      ]);

      const audit = await auditOf(TENANT_A);

      expect(audit[0]!.attributes).toEqual({
        provider: "youtube",
        code: "REFRESH_CODE_UNDECLARED"
      });
    });

    test("a refresher that throws is a failed attempt; its error text is never stored", async () => {
      const live = await seedLive(TENANT_A);
      const summary = await runJob([
        refresher(() => {
          throw new Error(`boom ${OLD_ACCESS}`);
        })
      ]);
      const everything = JSON.stringify([
        summary,
        await auditOf(TENANT_A),
        await connection(live.id)
      ]);

      expect(summary.totals).toMatchObject({ attempted: 1, failed: 1 });
      expect(everything).toContain("REFRESH_ERROR");
      expect(everything).not.toContain(OLD_ACCESS);
    });

    test("one failing connection does not stop the next", async () => {
      const first = await seedLive(TENANT_A, { expiresIn: "1 day" });
      const second = await seedLive(TENANT_A, { expiresIn: "2 days" });
      const youtube = refresher((input) =>
        input.connectionId === first.id ? failed("PROVIDER_UNAVAILABLE") : ok()
      );
      const summary = await runJob([youtube]);

      expect(summary.totals).toMatchObject({ failed: 1, refreshed: 1 });
      expect((await connection(second.id)).access_secret_id).not.toBe(
        second.accessId
      );
    });

    test("an unreadable token ends that grant and the others still refresh", async () => {
      const broken = await seedLive(TENANT_A, { expiresIn: "1 day" });
      const fine = await seedLive(TENANT_A, { expiresIn: "2 days" });

      await getAdminSql()`
        UPDATE awcms_channel_secrets SET ciphertext = 'v2:garbage:aa:bb:cc'
        WHERE id = ${broken.accessId}
      `;

      const youtube = refresher(() => ok());
      const summary = await runJob([youtube]);

      expect(summary.totals).toMatchObject({
        reauthorisationRequired: 1,
        refreshed: 1
      });
      expect(youtube.calls.map((c) => c.connectionId)).toEqual([fine.id]);
      expect((await connection(broken.id)).grant_state).toBe("expired");
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "TOKEN_UNREADABLE"
      });
    });

    test("an unexpected error on one tenant's connection is counted, and the other tenant still refreshes", async () => {
      const stuck = await seedLive(TENANT_A);

      const other = await seedLive(TENANT_B);
      const noRingForA: SecretStorePort = {
        ...store,
        async resolve(tx, input) {
          if (input.tenantId === TENANT_A) {
            throw new SecretStoreError("KEY_RING_UNAVAILABLE");
          }

          return store.resolve(tx, input);
        }
      };
      const summary = await runJob([refresher(() => ok())], {
        store: noRingForA
      });

      // The failure is that connection's, not the tenant pass's: counted, the
      // process would exit non-zero, and nothing about it reaches the row.
      expect(summary.totals).toMatchObject({ errors: 1, refreshed: 1 });
      expect((await connection(stuck.id)).access_secret_id).toBe(
        stuck.accessId
      );
      expect((await connection(other.id)).access_secret_id).not.toBe(
        other.accessId
      );
    });
  });

  describe("the scope allow-list (audit L4)", () => {
    test("a grant holding a scope outside the provider's list is not extended, and the provider is never called", async () => {
      const live = await seedLive(TENANT_A, {
        scopes: ["scope_a", "ads_management"]
      });
      const youtube = refresher(() => ok());
      const summary = await runJob([youtube]);

      // The stored scopes are checked BEFORE the call (audit M4 of PR #1777):
      // a token is never sent to the provider for a grant it will not extend.
      expect(youtube.calls).toHaveLength(0);
      expect(summary.totals.attempted).toBe(1);
      expect(summary.totals.reauthorisationRequired).toBe(1);
      expect((await connection(live.id)).grant_state).toBe("expired");
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "SCOPE_NOT_ALLOWED"
      });
      // Nothing was stored for it.
      expect(await secretCount(TENANT_A)).toBe(2);
    });

    test("a refreshed token reporting a WIDER scope set is discarded", async () => {
      const live = await seedLive(TENANT_A);

      await runJob([
        refresher(() => ok({ grantedScopes: ["scope_a", "scope_b"] }))
      ]);

      const after = await connection(live.id);

      expect(after).toMatchObject({
        grant_state: "expired",
        access_secret_id: live.accessId
      });
      expect(await secretCount(TENANT_A)).toBe(2);
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "SCOPE_WIDENED"
      });
    });

    test("a REDUCED scope set is refused too, and an identical one is accepted in any order", async () => {
      const live = await seedLive(TENANT_A, { scopes: ["scope_a", "scope_b"] });

      await runJob([refresher(() => ok({ grantedScopes: ["scope_a"] }))]);
      expect((await connection(live.id)).grant_state).toBe("expired");
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "SCOPE_REDUCED"
      });

      const second = await seedLive(TENANT_B, {
        scopes: ["scope_a", "scope_b"]
      });

      await runJob([
        refresher(() => ok({ grantedScopes: ["scope_b", "scope_a"] }))
      ]);
      expect((await connection(second.id)).grant_state).toBe("active");
      expect((await connection(second.id)).access_secret_id).not.toBe(
        second.accessId
      );
    });
  });

  describe("what an answer must look like", () => {
    test("a malformed token is never stored", async () => {
      const live = await seedLive(TENANT_A);

      await runJob([refresher(() => ok({ accessToken: "short" }))]);

      expect(await secretCount(TENANT_A)).toBe(2);
      expect((await connection(live.id)).access_secret_id).toBe(live.accessId);
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "TOKEN_SHAPE_REFUSED"
      });
    });

    test("an expiry in the past or past the guard's year is refused", async () => {
      const live = await seedLive(TENANT_A);

      await runJob([
        refresher(() => ok({ expiresAt: new Date(Date.now() - 60_000) }))
      ]);
      await endBackoff(live.id);
      await runJob([
        refresher(() =>
          ok({ expiresAt: new Date(Date.now() + 400 * 86_400_000) })
        )
      ]);

      expect((await connection(live.id)).access_secret_id).toBe(live.accessId);
      expect((await auditOf(TENANT_A)).map((a) => a.attributes.code)).toEqual([
        "EXPIRY_OUT_OF_BOUNDS",
        "EXPIRY_OUT_OF_BOUNDS"
      ]);
    });
  });

  describe("a lost answer", () => {
    test("a rotating refresher is retried once with the same token, and a second answer refreshes", async () => {
      const live = await seedLive(TENANT_A);
      const youtube = refresher(
        (_input, call) =>
          call === 1
            ? failed("TIMEOUT", { unknown: true })
            : ok({ refreshToken: NEW_REFRESH }),
        { rotatesRefreshToken: true }
      );
      const summary = await runJob([youtube]);

      expect(youtube.calls).toHaveLength(2);
      expect(youtube.calls[1]!.refreshToken).toBe(OLD_REFRESH);
      expect(summary.totals.refreshed).toBe(1);
      expect((await connection(live.id)).grant_state).toBe("active");
    });

    test("two lost answers of a rotating refresher end the grant instead of looping", async () => {
      const live = await seedLive(TENANT_A);
      const youtube = refresher(() => failed("TIMEOUT", { unknown: true }), {
        rotatesRefreshToken: true
      });
      const summary = await runJob([youtube]);

      expect(youtube.calls).toHaveLength(2);
      expect(summary.totals.reauthorisationRequired).toBe(1);
      expect((await connection(live.id)).grant_state).toBe("expired");
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "REFRESH_OUTCOME_UNKNOWN"
      });
    });

    test("a refresher that does not rotate is NOT retried inside the attempt", async () => {
      const live = await seedLive(TENANT_A);
      const youtube = refresher(() => failed("TIMEOUT", { unknown: true }));

      await runJob([youtube]);

      expect(youtube.calls).toHaveLength(1);
      expect((await connection(live.id)).grant_state).toBe("active");
    });
  });

  describe("the circuit breaker", () => {
    test("an open breaker stops that provider's queue without leasing the rest", async () => {
      const lives: Live[] = [];

      for (let i = 0; i < 8; i += 1) {
        lives.push(await seedLive(TENANT_A, { expiresIn: `${i + 1} days` }));
      }

      const youtube = refresher(() => failed("PROVIDER_UNAVAILABLE"));
      const summary = await runJob([youtube]);

      // Five consecutive failures open the provider breaker; the other three
      // are neither called nor leased.
      expect(youtube.calls).toHaveLength(5);
      expect(summary.totals).toMatchObject({
        attempted: 5,
        failed: 5,
        providersSkipped: 1
      });

      for (const untouched of lives.slice(5)) {
        expect(await connection(untouched.id)).toMatchObject({
          refresh_lease_until: null,
          refresh_failure_count: 0
        });
      }
    });

    test("an authoritative refusal is a healthy provider: the breaker stays closed", async () => {
      for (let i = 0; i < 7; i += 1) {
        await seedLive(TENANT_A, { expiresIn: `${i + 1} days` });
      }

      const youtube = refresher(() =>
        failed("INVALID_GRANT", { permanent: true })
      );
      const summary = await runJob([youtube]);

      expect(youtube.calls).toHaveLength(7);
      expect(summary.totals.providersSkipped).toBe(0);
    });
  });

  describe("the role's own bounds", () => {
    test("the leased-swap clause refuses the buggy-job shapes (no lease, lease kept, failures not reset); it is not a bound on a job that takes its own lease", async () => {
      const live = await seedLive(TENANT_A);
      const move = (leaseSet: string, failures: number) =>
        asRole(TENANT_A, async (tx) => {
          const fresh = await store.put(tx, {
            tenantId: TENANT_A,
            purpose: "provider_access_token",
            plaintext: NEW_ACCESS,
            createdBy: null
          });

          await tx`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${fresh.secretId},
                refresh_lease_until = CASE WHEN ${leaseSet}::text = 'keep'
                  THEN now() + interval '30 seconds' END,
                refresh_failure_count = ${failures},
                version = version + 1, updated_at = now()
            WHERE id = ${live.id}
          `;
        });

      // No lease was taken first.
      expect(await sqlState(() => move("release", 0))).toBe("23514");

      // The lease is taken, but kept while the pointer moves.
      await asRole(TENANT_A, (tx) =>
        acquireRefreshLease(tx, TENANT_A, live.id, new Date())
      );
      expect(await sqlState(() => move("keep", 0))).toBe("23514");
      // The lease is released but the failure count is not reset.
      expect(await sqlState(() => move("release", 2))).toBe("23514");
      // Nothing moved.
      expect((await connection(live.id)).access_secret_id).toBe(live.accessId);
    });

    test("the role cannot overwrite a token, write another purpose or degrade an account", async () => {
      const live = await seedLive(TENANT_A, { subject: "chan-2" });

      await getAdminSql()`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${TENANT_A}, 'youtube', 'channel', 'chan-2', 'probe',
                'oauth2', 'connected', ${live.id})
      `;

      expect(
        await sqlState(() =>
          asRole(
            TENANT_A,
            (tx) => tx`
            UPDATE awcms_channel_secrets SET ciphertext = 'v2:x:aa:bb:cc'
            WHERE id = ${live.accessId}
          `
          )
        )
      ).toBe("42501");
      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            store.put(tx, {
              tenantId: TENANT_A,
              purpose: "webhook_signing_secret",
              plaintext: "whsec-fixture-0000000000000001",
              createdBy: null
            })
          )
        )
      ).toBe("42501");

      // failRefresh's DEFAULT (degrade the accounts) is not available to the
      // role: the job passes `degradeAccounts: false`.
      const lease = (await asRole(TENANT_A, (tx) =>
        acquireRefreshLease(tx, TENANT_A, live.id, new Date())
      )) as { acquired: true; leaseVersion: number };

      expect(
        await sqlState(() =>
          asRole(TENANT_A, (tx) =>
            failRefresh(
              tx,
              TENANT_A,
              live.id,
              lease.leaseVersion,
              { permanent: true },
              new Date()
            )
          )
        )
      ).toBe("42501");
      expect((await connection(live.id)).grant_state).toBe("active");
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

  describe("readiness pins every sql/670 control exactly (mutations FAIL, restore passes)", () => {
    test("the audit policy admitting a free attribute FAILS by the pin AND by the probe", async () => {
      const name = "awcms_audit_events_social_token_insert";
      const original = await s3Statement(`CREATE POLICY ${name}\n`, "\n  );");
      const mutated = original.replace(
        "ARRAY['provider', 'code', 'derivedConnections']",
        "ARRAY['provider', 'code', 'derivedConnections', 'token']"
      );

      expect(mutated).not.toBe(original);

      const outcome = await readinessAround(
        `DROP POLICY ${name} ON awcms_audit_events; ${mutated}`,
        `DROP POLICY ${name} ON awcms_audit_events; ${original}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(name);
      expect(outcome.restored).toBe("pass");
    });

    test("the audit policy losing its closed refresh message FAILS", async () => {
      const name = "awcms_audit_events_social_token_insert";
      const original = await s3Statement(`CREATE POLICY ${name}\n`, "\n  );");
      const mutated = original.replace(
        "AND message = 'A provider connection token refresh failed; the next attempt follows after the retry interval.'",
        "AND message IS NOT NULL"
      );

      expect(mutated).not.toBe(original);

      const outcome = await readinessAround(
        `DROP POLICY ${name} ON awcms_audit_events; ${mutated}`,
        `DROP POLICY ${name} ON awcms_audit_events; ${original}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.restored).toBe("pass");
    });

    test("the leased-swap clause removed from the guard FAILS by the pin AND by the probe", async () => {
      const create = await s3Statement(
        "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()",
        "$function$;"
      );
      const weakened = create.replace(
        "AND (OLD.refresh_lease_until IS NULL\n            OR NEW.refresh_lease_until IS NOT NULL",
        "AND (false AND OLD.refresh_lease_until IS NULL\n            OR NEW.refresh_lease_until IS NOT NULL"
      );

      expect(weakened).not.toBe(create);

      const outcome = await readinessAround(weakened, create);
      const joined = outcome.probeFindings.join(" | ");

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_provider_connections_social_token_guard"
      );
      expect(joined).toContain(
        "move a live token pointer outside a leased refresh (no lease taken: the buggy-job shape)"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("the guard with the failure-count reset dropped FAILS by the probe", async () => {
      const create = await s3Statement(
        "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()",
        "$function$;"
      );
      const weakened = create.replace(
        "            OR NEW.refresh_failure_count IS DISTINCT FROM 0\n            OR NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id",
        "            OR NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id"
      );

      expect(weakened).not.toBe(create);

      const outcome = await readinessAround(weakened, create);

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.probeFindings.join(" | ")).toContain(
        "move a live token pointer without resetting the failure count"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("the guard trigger disabled FAILS", async () => {
      const outcome = await readinessAround(
        "ALTER TABLE awcms_channel_provider_connections DISABLE TRIGGER awcms_channel_provider_connections_social_token_guard",
        "ALTER TABLE awcms_channel_provider_connections ENABLE TRIGGER awcms_channel_provider_connections_social_token_guard"
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.restored).toBe("pass");
    });

    test("an UPDATE on a token's ciphertext granted to the role FAILS", async () => {
      const outcome = await readinessAround(
        `GRANT UPDATE (ciphertext) ON awcms_channel_secrets TO ${ROLE}`,
        `REVOKE UPDATE (ciphertext) ON awcms_channel_secrets FROM ${ROLE}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.restored).toBe("pass");
    });

    test("an UPDATE on the accounts granted to the role FAILS", async () => {
      const outcome = await readinessAround(
        `GRANT UPDATE (status) ON awcms_channel_accounts TO ${ROLE}`,
        `REVOKE UPDATE (status) ON awcms_channel_accounts FROM ${ROLE}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.restored).toBe("pass");
    });
  });

  describe("ADR-0174 S4: outcome metrics and the days-to-expiry gauge", () => {
    let port: ReturnType<typeof createInMemoryMetricsPort>;

    beforeEach(() => {
      port = createInMemoryMetricsPort();
      setMetricsPort(port);
    });

    afterEach(() => resetMetricsPortForTests());

    const refreshCounters = () =>
      Object.fromEntries(
        Object.entries(port.getSnapshot().counters).filter(([key]) =>
          key.startsWith("channel_token_refresh_total")
        )
      );
    const series = (provider: string, outcome: string) =>
      `channel_token_refresh_total{outcome=${outcome},provider=${provider}}`;

    test("each outcome is counted once, under the closed provider label and nothing else", async () => {
      const ok1 = await seedLive(TENANT_A, { expiresIn: "1 day" });
      const soft = await seedLive(TENANT_A, { expiresIn: "2 days" });
      const hard = await seedLive(TENANT_A, { expiresIn: "3 days" });
      const youtube = refresher((input) =>
        input.connectionId === ok1.id
          ? ok()
          : input.connectionId === soft.id
            ? failed("PROVIDER_UNAVAILABLE")
            : failed("INVALID_GRANT", { permanent: true })
      );

      await runJob([youtube]);

      expect(refreshCounters()).toEqual({
        [series("youtube", "refreshed")]: 1,
        [series("youtube", "failed")]: 1,
        [series("youtube", "reauthorisation_required")]: 1
      });
      void hard;

      // Nothing that identifies a tenant, a connection, a token or a failure
      // code reaches any series, of any metric.
      const everything = JSON.stringify(port.getSnapshot());

      for (const forbidden of [
        TENANT_A,
        ok1.id,
        soft.id,
        hard.id,
        OLD_ACCESS,
        NEW_ACCESS,
        "INVALID_GRANT",
        "PROVIDER_UNAVAILABLE"
      ]) {
        expect(everything).not.toContain(forbidden);
      }
    });

    test("a lease lost to a race BEFORE the call is lease_contended; one that moved UNDER the call is lease_lost", async () => {
      const first = await seedLive(TENANT_A, { expiresIn: "1 day" });
      const raced = await seedLive(TENANT_A, { expiresIn: "2 days" });
      const moved = await seedLive(TENANT_A, { expiresIn: "3 days" });
      const youtube = refresher(async (input) => {
        if (input.connectionId === first.id) {
          // Another worker takes the next candidate's lease after the batch was
          // selected: the lease acquire of `raced` is refused, no call is made.
          await getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '1 hour'
            WHERE id = ${raced.id}
          `;
        }

        if (input.connectionId === moved.id) {
          // The provider answered, but the lease version moved meanwhile.
          await getAdminSql()`
            UPDATE awcms_channel_provider_connections
            SET version = version + 1 WHERE id = ${moved.id}
          `;
        }

        return ok();
      });

      const summary = await runJob([youtube]);

      expect(summary.totals).toMatchObject({
        refreshed: 1,
        leaseLost: 2,
        attempted: 2
      });
      expect(youtube.calls.map((call) => call.connectionId)).toEqual([
        first.id,
        moved.id
      ]);
      expect(refreshCounters()).toEqual({
        [series("youtube", "refreshed")]: 1,
        [series("youtube", "lease_contended")]: 1,
        [series("youtube", "lease_lost")]: 1
      });
    });

    test("an open breaker is circuit_open once per provider per run, and an unexpected error is error", async () => {
      for (let i = 0; i < 8; i += 1) {
        await seedLive(TENANT_A, { expiresIn: `${i + 1} days` });
      }

      await runJob([refresher(() => failed("PROVIDER_UNAVAILABLE"))]);

      expect(refreshCounters()).toEqual({
        [series("youtube", "failed")]: 5,
        [series("youtube", "circuit_open")]: 1
      });

      port.reset();
      resetProviderCircuitBreakersForTests();
      await resetDatabase();
      await seedTenants();

      await seedLive(TENANT_A);

      const noRing: SecretStorePort = {
        ...store,
        async resolve() {
          throw new SecretStoreError("KEY_RING_UNAVAILABLE");
        }
      };

      await runJob([refresher(() => ok())], { store: noRing });

      expect(refreshCounters()).toEqual({ [series("youtube", "error")]: 1 });
    });

    test("the gauge holds every provider and bucket, zeros included, and sums across tenants", async () => {
      await seedLive(TENANT_A, { expiresIn: "3 days" });
      await seedLive(TENANT_A, { expiresIn: "10 days" });
      await seedLive(TENANT_A, { expiresIn: "40 days" });
      await seedLive(TENANT_A, { expiresIn: null });
      await seedLive(TENANT_A, { expiresIn: "1 day", state: "expired" });
      await seedLive(TENANT_B, { provider: "facebook", expiresIn: "2 days" });
      await seedLive(TENANT_B, { expiresIn: "5 days" });

      // A connector for a provider nobody connected: it refreshes nothing, the
      // run only observes.
      const summary = await runJob([
        refresher(() => ok(), { provider: "tiktok" })
      ]);
      const youtube = summary.expiry.get("youtube")!;
      const gauges = port.getSnapshot().gauges;
      const cell = (provider: string, bucket: string) =>
        gauges[
          `channel_token_connections{expiryBucket=${bucket},provider=${provider}}`
        ];

      expect(Object.fromEntries(youtube)).toEqual({
        expired: 1,
        within_7d: 2,
        within_14d: 1,
        later: 1,
        no_expiry: 1
      });
      expect(Object.fromEntries(summary.expiry.get("facebook")!)).toEqual({
        within_7d: 1
      });
      // Six providers x five buckets, every cell set.
      expect(
        Object.keys(gauges).filter((key) =>
          key.startsWith("channel_token_connections")
        )
      ).toHaveLength(30);
      expect(cell("youtube", "within_7d")).toBe(2);
      expect(cell("facebook", "within_7d")).toBe(1);
      expect(cell("tiktok", "later")).toBe(0);
      expect(cell("youtube", "expired")).toBe(1);
      expect(formatTokenHealthLine(summary.expiry)).toBe(
        "expiry facebook=within_7d:1 youtube=expired:1,within_7d:2,within_14d:1,later:1,no_expiry:1"
      );
    });

    test("a grant that is not live (failed) is not counted", async () => {
      await seedLive(TENANT_A, { expiresIn: "3 days" });
      // `failed` holds no token worth watching.
      await getAdminSql()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state)
        VALUES (${TENANT_A}, 'youtube', 'oauth2', 'failed')
      `;

      const summary = await runJob([
        refresher(() => ok(), { provider: "tiktok" })
      ]);

      expect(Object.fromEntries(summary.expiry.get("youtube")!)).toEqual({
        within_7d: 1
      });
    });

    test("an expiry probe that fails makes the snapshot UNKNOWN: no gauge, a closed counter, a non-zero exit, and refreshing still happened", async () => {
      const a = await seedLive(TENANT_A, { expiresIn: "1 day" });

      await seedLive(TENANT_B, { expiresIn: "2 days" });

      const probeFailures: string[] = [];
      const summary = await runTokenRefreshJob(roleLogin!, {
        refreshers: [refresher(() => ok())],
        correlationId: CORRELATION,
        store,
        // Tenant B's probe fails; tenant A's is the real one.
        probeExpiry: async (tx, tenantId) => {
          if (tenantId === TENANT_B) throw new Error("probe boom");

          return probeTokenExpiryBuckets(tx, tenantId);
        },
        onProbeFailure: (tenantId) => probeFailures.push(tenantId)
      });

      // Refreshing is unaffected: both tenants' connections were refreshed
      // (the pass ran before the probe).
      expect(summary.totals.refreshed).toBe(2);
      expect((await connection(a.id)).expires_later).toBe(true);
      expect(summary.probeFailures).toBe(1);
      expect(probeFailures).toEqual([TENANT_B]);
      // Tenant A's count is there, but a snapshot with a tenant missing is not
      // shown as one: the gauge is not set at all, not even to zeros.
      const snapshot = port.getSnapshot();

      expect(
        Object.keys(snapshot.gauges).filter((key) =>
          key.startsWith("channel_token_connections")
        )
      ).toEqual([]);
      expect(
        snapshot.counters["channel_token_expiry_probe_failures_total{}"]
      ).toBe(1);
      expect(formatTokenHealthLine(summary.expiry, summary.probeFailures)).toBe(
        "expiry unknown (1 tenant not probed)"
      );
      expect(tokenRefreshExitCode(summary, 0)).toBe(1);
    });

    test("when every probe works the gauge is set and the failure counter is not", async () => {
      await seedLive(TENANT_A, { expiresIn: "1 day" });

      const summary = await runJob([
        refresher(() => ok(), { provider: "tiktok" })
      ]);
      const snapshot = port.getSnapshot();

      expect(summary.probeFailures).toBe(0);
      expect(
        Object.keys(snapshot.gauges).filter((key) =>
          key.startsWith("channel_token_connections")
        )
      ).toHaveLength(30);
      expect(
        Object.keys(snapshot.counters).filter((key) =>
          key.startsWith("channel_token_expiry_probe_failures_total")
        )
      ).toEqual([]);
      expect(tokenRefreshExitCode(summary, 0)).toBe(0);
    });

    test("the exact edges: 7 days and 14 days are INCLUSIVE in SQL and in the pure rule alike", async () => {
      const live = await seedLive(TENANT_A, { expiresIn: "30 days" });

      // Millisecond-aligned, so the instants below are exact in JS and in SQL.
      await getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET expires_at = date_trunc('milliseconds', expires_at)
        WHERE id = ${live.id}
      `;

      const expires = (
        (await getAdminSql()`
          SELECT expires_at FROM awcms_channel_provider_connections WHERE id = ${live.id}
        `) as { expires_at: Date }[]
      )[0]!.expires_at;
      const DAY_MS = 24 * 60 * 60 * 1000;
      const instants = [
        [7 * DAY_MS, "within_7d"],
        [7 * DAY_MS + 1, "within_14d"],
        [14 * DAY_MS, "within_14d"],
        [14 * DAY_MS + 1, "later"],
        [1, "within_7d"],
        [0, "expired"]
      ] as const;

      for (const [leftMs, expected] of instants) {
        const at = new Date(expires.getTime() - leftMs);
        const probed = await asRole(TENANT_A, (tx) =>
          probeTokenExpiryBuckets(tx, TENANT_A, at)
        );

        expect({ leftMs, sql: [...probed.get("youtube")!.keys()] }).toEqual({
          leftMs,
          sql: [expected]
        });
        expect(
          tokenExpiryBucket({
            grantState: "active",
            expiresAt: expires,
            now: at
          })
        ).toBe(expected);
      }
    });

    test("the SQL buckets equal the pure rule on both sides of each edge, as the role", async () => {
      const edges = [
        "-1 minute",
        "1 minute",
        "6 days 23:59:00",
        "7 days 00:01:00",
        "13 days 23:59:00",
        "14 days 00:01:00"
      ];

      for (const edge of edges) {
        await seedLive(TENANT_A, { expiresIn: edge });
      }

      await seedLive(TENANT_A, { expiresIn: null });
      await seedLive(TENANT_A, { expiresIn: "1 day", state: "expired" });

      const rows = (await getAdminSql()`
        SELECT grant_state, expires_at, now() AS now
        FROM awcms_channel_provider_connections
        WHERE tenant_id = ${TENANT_A}
      `) as { grant_state: string; expires_at: Date | null; now: Date }[];
      const expected: TokenExpiryCounts = new Map();

      for (const row of rows) {
        const bucket = tokenExpiryBucket({
          grantState: row.grant_state,
          expiresAt: row.expires_at,
          now: row.now
        });

        if (bucket === null) continue;

        const byBucket = expected.get("youtube") ?? new Map();

        byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + 1);
        expected.set("youtube", byBucket);
      }

      const probed = await asRole(TENANT_A, (tx) =>
        probeTokenExpiryBuckets(tx, TENANT_A)
      );

      expect(Object.fromEntries(probed.get("youtube")!)).toEqual(
        Object.fromEntries(expected.get("youtube")!)
      );
      // Every bucket occurs, so no edge is untested.
      expect([...probed.get("youtube")!.keys()].sort()).toEqual(
        [...TOKEN_EXPIRY_BUCKETS].sort()
      );
    });
  });
});
