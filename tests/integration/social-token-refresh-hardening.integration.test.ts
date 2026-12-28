/**
 * Issue #1778 (audit L1, L2, L5, L6 and L7 of PR #1777): the residual hardening
 * of the token-refresh job and of what sql/830 lets the token role
 * `awcms_social_token` write, proven on a REAL login as that role (never a
 * `SET ROLE` from a superuser: the guard reads `current_user`).
 *
 *   * L1: the expiry of a live grant changes only together with the refreshed
 *     access token. A lengthened, shortened or NULL expiry with no swap is
 *     refused, with or without a lease; the lease and the failure backoff leave
 *     it alone; readiness pins the clause and the probe catches its removal.
 *   * L2: an audit row names a connection of its own tenant, of the provider it
 *     says, in the state its action implies; `derivedConnections` is 0 to 50.
 *   * L5: the time a connection's tokens are held is bounded by the lease the
 *     job takes, with margin, and a call that never answers is cut off.
 *   * L6: an unexpected error on one connection is logged as a closed tuple
 *     `{connectionId, sqlstate}`, never a message that could carry a token.
 *   * L7: the REAL entry point is spawned through the injection seam, so the
 *     `current_user` refusal is reachable.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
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
import {
  resetDatabaseCircuitBreakerForTests,
  resetProviderCircuitBreakersForTests
} from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  acquireRefreshLease,
  failRefresh
} from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  type SecretStorePort
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  refreshLeaseSeconds,
  type ChannelTokenRefresher,
  type TokenRefreshInput,
  type TokenRefreshResult
} from "../../src/modules/channel-accounts/domain/channel-token-refresh";
import { checkWorkerSetupRoleGrants } from "../../scripts/security-readiness";
import { probeSocialTokenRole } from "../../scripts/lib/social-token-probe";
import { runTokenRefreshJob } from "../../scripts/social-publishing-token-refresh";

const TENANT_A = "a1778c01-0000-4000-8000-00000000000a";
const TENANT_B = "a1778c01-0000-4000-8000-00000000000b";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1778-fixture-password";
// sql/831 (Issue #1825) re-creates the audit insert policy of sql/830 with a
// state for EVERY action; the mutations below restore the CURRENT text.
// sql/900 re-creates the audit policy again (Issue #1839): its text is the latest.
const STATE_FILE = "sql/900_awcms_social_token_audit_transition_binding.sql";
// sql/1111 (Issue #2358) re-creates the transition guard; its text is the latest.
const GUARD_FILE = "sql/1111_awcms_channel_authorization_end.sql";
const CORRELATION = "a1778c01-0000-4000-8000-0000000000cc";
const OLD_ACCESS = "OLDaccessTOKEN-0000000000000001";
const OLD_REFRESH = "OLDrefreshTOKEN-000000000000002";
const NEW_ACCESS = "NEWaccessTOKEN-0000000000000001";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 11) % 251)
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

type Live = { id: string; accessId: string; refreshId: string | null };

async function seedLive(
  tenantId: string,
  options: {
    provider?: string;
    expiresIn?: string | null;
    state?: string;
    scopes?: string[];
  } = {}
): Promise<Live> {
  const provider = options.provider ?? "youtube";
  const accessId = await putSecret(
    tenantId,
    "provider_access_token",
    OLD_ACCESS
  );
  const refreshId = await putSecret(
    tenantId,
    "provider_refresh_token",
    OLD_REFRESH
  );
  const expiresIn =
    options.expiresIn === undefined ? "2 days" : options.expiresIn;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, granted_scopes,
       scope_list_hash, issued_at, expires_at, access_secret_id,
       refresh_secret_id)
    VALUES (${tenantId}, ${provider}, 'oauth2', ${options.state ?? "active"},
            ${getAdminSql().array(options.scopes ?? ["scope_a"], "text")},
            'sha256:fixture', now() - interval '30 days',
            CASE WHEN ${expiresIn}::text IS NULL THEN NULL
                 ELSE now() + ${expiresIn}::interval END,
            ${accessId}, ${refreshId})
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, accessId, refreshId };
}

async function connectionRow(id: string) {
  return (
    (await getAdminSql()`
      SELECT grant_state, access_secret_id, refresh_failure_count,
             extract(epoch FROM (refresh_lease_until - now())) AS lease_seconds
      FROM awcms_channel_provider_connections WHERE id = ${id}
    `) as {
      grant_state: string;
      access_secret_id: string | null;
      refresh_failure_count: number;
      lease_seconds: string | null;
    }[]
  )[0]!;
}

async function auditOf(tenantId: string) {
  return (await getAdminSql()`
    SELECT action, attributes
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND module_key = 'channel_accounts'
    ORDER BY created_at, id
  `) as { action: string; attributes: Record<string, unknown> }[];
}

async function expiryOf(id: string): Promise<Date | null> {
  return (
    (await getAdminSql()`
      SELECT expires_at FROM awcms_channel_provider_connections WHERE id = ${id}
    `) as { expires_at: Date | null }[]
  )[0]!.expires_at;
}

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT_A, "stk1778-a"],
    [TENANT_B, "stk1778-b"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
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

async function statement(
  head: string,
  end: string,
  file: string
): Promise<string> {
  const text = await Bun.file(file).text();
  const from = text.indexOf(head);
  const to = text.indexOf(end, from);

  if (from < 0 || to < 0) throw new Error(`no ${head} in ${file}`);

  return text.slice(from, to + end.length);
}

const GUARD_HEAD =
  "CREATE OR REPLACE FUNCTION awcms_channel_provider_connections_social_token_guard()";
const POLICY_NAME = "awcms_audit_events_social_token_insert";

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
      "rotatesRefreshToken" | "failureCodes" | "windowSeconds" | "retrySeconds"
    >
  > = {}
): ScriptedRefresher {
  const calls: TokenRefreshInput[] = [];

  return {
    provider: "youtube",
    allowedScopes: ["scope_a", "scope_b"],
    failureCodes: options.failureCodes ?? ["INVALID_GRANT", "PROVIDER_DOWN"],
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
    store?: SecretStorePort;
    callDeadlineMs?: number;
    onConnectionError?: (tuple: {
      connectionId: string;
      sqlstate: string;
    }) => void;
  } = {}
) =>
  runTokenRefreshJob(roleLogin!, {
    refreshers,
    correlationId: CORRELATION,
    store: extra.store ?? store,
    callDeadlineMs: extra.callDeadlineMs,
    onConnectionError: extra.onConnectionError
  });

const suite = integrationEnabled ? describe : describe.skip;

suite("Issue #1778: residual hardening of the token-refresh role", () => {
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

  describe("L1: the expiry of a live grant changes only with the swap that carries it", () => {
    const setExpiry = (id: string, expression: string) =>
      asRole(TENANT_A, (tx) =>
        tx.unsafe(
          `UPDATE awcms_channel_provider_connections
             SET expires_at = ${expression}, version = version + 1,
                 updated_at = now()
             WHERE id = '${id}'`
        )
      );

    test("a lengthened, shortened or NULL expiry with no refresh is refused, and nothing changes", async () => {
      const live = await seedLive(TENANT_A, { expiresIn: "2 days" });
      const before = await expiryOf(live.id);

      for (const expression of [
        "now() + interval '60 days'",
        "now() + interval '1 hour'",
        "NULL"
      ]) {
        expect(
          await sqlState(() => setExpiry(live.id, expression)),
          expression
        ).toBe("23514");
      }

      expect(await expiryOf(live.id)).toEqual(before);
    });

    test("holding the refresh lease does not open it: a lengthened or NULL expiry is still refused", async () => {
      const live = await seedLive(TENANT_A, { expiresIn: "2 days" });

      await asRole(TENANT_A, (tx) =>
        acquireRefreshLease(tx, TENANT_A, live.id, new Date())
      );

      for (const expression of ["now() + interval '60 days'", "NULL"]) {
        expect(
          await sqlState(() => setExpiry(live.id, expression)),
          expression
        ).toBe("23514");
      }
    });

    test("the lease and the failure backoff leave the expiry alone and still work", async () => {
      const live = await seedLive(TENANT_A, { expiresIn: "2 days" });
      const before = await expiryOf(live.id);
      const lease = (await asRole(TENANT_A, (tx) =>
        acquireRefreshLease(tx, TENANT_A, live.id, new Date())
      )) as { acquired: true; leaseVersion: number };

      expect(lease.acquired).toBe(true);

      const outcome = await asRole(TENANT_A, (tx) =>
        failRefresh(
          tx,
          TENANT_A,
          live.id,
          lease.leaseVersion,
          { permanent: false, degradeAccounts: false, retryAfterSeconds: 600 },
          new Date()
        )
      );

      expect(outcome.outcome).toBe("backoff");
      expect(await expiryOf(live.id)).toEqual(before);
    });

    test("a swap that carries a new expiry still works (the positive control)", async () => {
      const live = await seedLive(TENANT_A, { expiresIn: "2 days" });
      const summary = await runJob([
        refresher(() => ({
          outcome: "refreshed",
          accessToken: NEW_ACCESS,
          refreshToken: null,
          expiresAt: new Date(Date.now() + 10 * 86_400_000),
          grantedScopes: null
        }))
      ]);

      expect(summary.totals.refreshed).toBe(1);
      expect((await expiryOf(live.id))!.getTime() - Date.now()).toBeGreaterThan(
        9 * 86_400_000
      );
    });

    test("MUTATION: the clause removed FAILS readiness by the pin AND by the probe; restored passes", async () => {
      const create = await statement(GUARD_HEAD, "$function$;", GUARD_FILE);
      const weakened = create.replace(
        "    IF NEW.expires_at IS DISTINCT FROM OLD.expires_at\n       AND NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id THEN",
        "    IF false AND NEW.expires_at IS DISTINCT FROM OLD.expires_at\n       AND NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id THEN"
      );

      expect(weakened).not.toBe(create);

      const outcome = await readinessAround(weakened, create);
      const joined = outcome.probeFindings.join(" | ");

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(
        "awcms_channel_provider_connections_social_token_guard"
      );
      expect(joined).toContain(
        "lengthen the expiry of a live grant without a refresh"
      );
      expect(joined).toContain(
        "clear the expiry of a live grant without a refresh"
      );
      expect(outcome.restored).toBe("pass");
    });
  });

  describe("L2: an audit row names a connection of its own tenant", () => {
    const FAILED =
      "A provider connection token refresh failed; the next attempt follows after the retry interval.";
    const REAUTH =
      "A provider connection could not be refreshed and is no longer usable; the person must authorise again.";
    const COMPLETED =
      "A provider connection hand-off was exchanged and its tokens stored.";
    // sql/900 (Issue #1839): an action that moves a state also needs THIS
    // transaction to have written the connection. The seeded row is from an
    // earlier transaction, so `touch` makes the role's own legitimate
    // `active -> active` write (version + 1, the transaction clock) first, as
    // the lease and backoff statements do; what is then probed is the CONTENT.
    const insert = (
      tenantId: string,
      resourceId: string,
      action: string,
      message: string,
      attributes: unknown,
      severity = "warning",
      touch = false
    ) =>
      asRole(tenantId, async (tx) => {
        if (touch) {
          await tx`
            UPDATE awcms_channel_provider_connections
            SET version = version + 1, updated_at = now()
            WHERE id = ${resourceId}`;
        }

        return tx`
          INSERT INTO awcms_audit_events
            (tenant_id, module_key, action, resource_type, resource_id,
             severity, message, attributes)
          VALUES (${tenantId}, 'channel_accounts', ${action},
                  'channel_provider_connection', ${resourceId},
                  ${severity}, ${message}, ${attributes}::jsonb)`;
      });

    test("a row for a uuid that is no connection, or for another tenant's connection, is refused", async () => {
      const mine = await seedLive(TENANT_A);
      const theirs = await seedLive(TENANT_B);
      const failure = (resourceId: string, touch = false) =>
        insert(
          TENANT_A,
          resourceId,
          "channel_accounts.connection.refresh_failed",
          FAILED,
          { provider: "youtube", code: "PROVIDER_DOWN" },
          "warning",
          touch
        );

      expect(await sqlState(() => failure(mine.id, true))).toBeNull();
      expect(await sqlState(() => failure(crypto.randomUUID()))).toBe("42501");
      expect(await sqlState(() => failure(theirs.id))).toBe("42501");
    });

    test("a reauthorisation row needs an EXPIRED grant, a refresh_failed row an ACTIVE one", async () => {
      const active = await seedLive(TENANT_A);
      const expired = await seedLive(TENANT_A, { state: "expired" });
      const reauth = (id: string) =>
        insert(
          TENANT_A,
          id,
          "channel_accounts.connection.reauthorisation_required",
          REAUTH,
          { provider: "youtube", code: "INVALID_GRANT" }
        );
      const failure = (id: string, touch = false) =>
        insert(
          TENANT_A,
          id,
          "channel_accounts.connection.refresh_failed",
          FAILED,
          { provider: "youtube", code: "PROVIDER_DOWN" },
          "warning",
          touch
        );
      // The positive control of the reauthorisation row is the real thing: the
      // grant ENDS in the same transaction (active -> expired), as failRefresh
      // does it (an `expired` row cannot be touched, so seeding one earlier
      // could never satisfy the moment).
      const ending = await seedLive(TENANT_A);

      expect(await sqlState(() => reauth(active.id))).toBe("42501");
      expect(await sqlState(() => failure(expired.id))).toBe("42501");
      expect(
        await sqlState(() =>
          asRole(TENANT_A, async (tx) => {
            await failRefresh(
              tx,
              TENANT_A,
              ending.id,
              1,
              {
                permanent: true,
                degradeAccounts: false,
                retryAfterSeconds: 60,
                maxFailures: 5
              },
              new Date()
            );

            return tx`
              INSERT INTO awcms_audit_events
                (tenant_id, module_key, action, resource_type, resource_id,
                 severity, message, attributes)
              VALUES (${TENANT_A}, 'channel_accounts',
                      'channel_accounts.connection.reauthorisation_required',
                      'channel_provider_connection', ${ending.id},
                      'warning', ${REAUTH},
                      ${{ provider: "youtube", code: "INVALID_GRANT" }}::jsonb)`;
          })
        )
      ).toBeNull();
      expect(await sqlState(() => failure(active.id, true))).toBeNull();
    });

    test("a provider that is not the connection's own is refused", async () => {
      const live = await seedLive(TENANT_A, { provider: "youtube" });

      expect(
        await sqlState(() =>
          insert(
            TENANT_A,
            live.id,
            "channel_accounts.connection.refresh_failed",
            FAILED,
            { provider: "tiktok", code: "PROVIDER_DOWN" },
            "warning",
            true
          )
        )
      ).toBe("42501");
    });

    test("derivedConnections is a whole number from 0 to 50", async () => {
      const live = await seedLive(TENANT_A, { state: "active" });
      const completed = (derived: unknown) =>
        insert(
          TENANT_A,
          live.id,
          "channel_accounts.connection.exchange_completed",
          COMPLETED,
          { provider: "youtube", derivedConnections: derived },
          "info",
          true
        );

      for (const ok of [0, 1, 9, 10, 49, 50]) {
        expect(await sqlState(() => completed(ok)), String(ok)).toBeNull();
      }

      for (const bad of [51, 60, 99, 100, -1, 1.5, "7"]) {
        expect(await sqlState(() => completed(bad)), String(bad)).toBe("42501");
      }
    });

    test("MUTATION: the connection correlation dropped FAILS readiness by the pin AND by the probe", async () => {
      const original = await statement(
        `CREATE POLICY ${POLICY_NAME}\n`,
        "\n  );",
        STATE_FILE
      );
      const from = original.indexOf("    AND EXISTS (");
      const mutated = `${original.slice(0, from).trimEnd()}\n  );`;

      expect(from).toBeGreaterThan(0);

      const outcome = await readinessAround(
        `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`,
        `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
      );
      const joined = outcome.probeFindings.join(" | ");

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(POLICY_NAME);
      expect(joined).toContain(
        "write an audit row for a uuid that is no connection"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("MUTATION: the state of the refresh actions loosened FAILS", async () => {
      const original = await statement(
        `CREATE POLICY ${POLICY_NAME}\n`,
        "\n  );",
        STATE_FILE
      );
      const mutated = original.replace(
        "THEN ARRAY['expired']",
        "THEN ARRAY['expired', 'active']"
      );

      expect(mutated).not.toBe(original);

      const outcome = await readinessAround(
        `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`,
        `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.probeFindings.join(" | ")).toContain(
        "write a reauthorisation row for a grant that is still active"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("MUTATION: derivedConnections widened back to two digits FAILS", async () => {
      const original = await statement(
        `CREATE POLICY ${POLICY_NAME}\n`,
        "\n  );",
        STATE_FILE
      );
      // A replacer function: a `$'` in a replacement STRING is a pattern.
      const mutated = original.replace(
        "'^(0|[1-9]|[1-4][0-9]|50)$'",
        () => "'^[0-9]{1,2}$'"
      );

      expect(mutated).not.toBe(original);

      const outcome = await readinessAround(
        `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`,
        `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.probeFindings.join(" | ")).toContain(
        "write derivedConnections above the 50 the exchange derives"
      );
      expect(outcome.restored).toBe("pass");
    });
  });

  describe("L3: a failure code is audited only when its connector declared it", () => {
    test("a token-shaped code the connector did not declare is replaced and never written", async () => {
      const live = await seedLive(TENANT_A);
      const fragment = "EAAGTOKENFRAGMENT0123456789";

      await runJob([
        refresher(() => failed(fragment), { failureCodes: ["INVALID_GRANT"] })
      ]);

      const rows = await auditOf(TENANT_A);

      expect(rows).toHaveLength(1);
      expect(rows[0]!.attributes).toEqual({
        provider: "youtube",
        code: "REFRESH_CODE_UNDECLARED"
      });
      expect(JSON.stringify(rows)).not.toContain(fragment);
      expect((await connectionRow(live.id)).grant_state).toBe("active");
    });

    test("a declared code is audited as given", async () => {
      await seedLive(TENANT_A);
      await runJob([
        refresher(() => failed("INVALID_GRANT", { permanent: true }), {
          failureCodes: ["INVALID_GRANT"]
        })
      ]);

      expect((await auditOf(TENANT_A))[0]!.attributes).toEqual({
        provider: "youtube",
        code: "INVALID_GRANT"
      });
    });

    test("a job code a connector returns is NOT passed off as the job's: it is undeclared", async () => {
      await seedLive(TENANT_A);
      await runJob([
        refresher(() => failed("EXPIRY_OUT_OF_BOUNDS"), {
          failureCodes: ["INVALID_GRANT"]
        })
      ]);

      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "REFRESH_CODE_UNDECLARED"
      });
    });
  });

  describe("L5: the time of an attempt is bounded and the lease outlives it", () => {
    test("the lease is taken for both calls plus the margin, not the 30 s of old", async () => {
      const live = await seedLive(TENANT_A);
      let leaseSeconds = -1;
      const youtube = refresher(async () => {
        leaseSeconds = Number((await connectionRow(live.id)).lease_seconds);

        return failed("PROVIDER_DOWN");
      });

      await runJob([youtube], { callDeadlineMs: 400 });

      const wanted = refreshLeaseSeconds(400);

      expect(wanted).toBeGreaterThanOrEqual(2 * 0.4 + 60);
      expect(leaseSeconds).toBeGreaterThan(wanted - 5);
      expect(leaseSeconds).toBeLessThanOrEqual(wanted);
    });

    test("a call that never answers is cut off, is a lost answer, and a non-rotating refresher is not retried", async () => {
      const live = await seedLive(TENANT_A);
      const youtube = refresher(
        () => new Promise<TokenRefreshResult>(() => {}),
        {
          failureCodes: ["PROVIDER_DOWN"]
        }
      );
      const started = Date.now();
      const summary = await runJob([youtube], { callDeadlineMs: 150 });

      expect(Date.now() - started).toBeLessThan(5_000);
      expect(youtube.calls).toHaveLength(1);
      expect(summary.totals).toMatchObject({
        attempted: 1,
        failed: 1,
        errors: 0
      });
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "REFRESH_TIMEOUT"
      });
      expect((await connectionRow(live.id)).grant_state).toBe("active");
    });

    test("a rotating refresher that never answers is tried ONCE more, then the grant ends: two deadlines, inside the lease", async () => {
      const live = await seedLive(TENANT_A);
      const youtube = refresher(
        () => new Promise<TokenRefreshResult>(() => {}),
        {
          rotatesRefreshToken: true
        }
      );
      const started = Date.now();
      const summary = await runJob([youtube], { callDeadlineMs: 150 });
      const elapsedMs = Date.now() - started;

      expect(youtube.calls).toHaveLength(2);
      expect(elapsedMs).toBeGreaterThanOrEqual(300);
      expect(elapsedMs / 1000).toBeLessThan(refreshLeaseSeconds(150));
      expect(summary.totals.reauthorisationRequired).toBe(1);
      expect((await connectionRow(live.id)).grant_state).toBe("expired");
      expect((await auditOf(TENANT_A))[0]!.attributes).toMatchObject({
        code: "REFRESH_OUTCOME_UNKNOWN"
      });
    });
  });

  describe("L-c (issue #1825): a call past its deadline is cancelled, not left running", () => {
    /** Resolves (or rejects) when the call's signal is aborted, as a refresher that honours it would. */
    const whenAborted = <T>(
      input: TokenRefreshInput,
      settle: (
        resolve: (value: T) => void,
        reject: (e: unknown) => void
      ) => void
    ) =>
      new Promise<T>((resolve, reject) => {
        input.signal.addEventListener("abort", () => settle(resolve, reject));
      });

    test("every call gets an AbortSignal, aborted when the deadline passes", async () => {
      await seedLive(TENANT_A);

      const signals: AbortSignal[] = [];
      const abortedAt: number[] = [];
      const started = Date.now();
      const youtube = refresher((input) => {
        signals.push(input.signal);
        input.signal.addEventListener("abort", () =>
          abortedAt.push(Date.now() - started)
        );

        return new Promise<TokenRefreshResult>(() => {});
      });

      await runJob([youtube], { callDeadlineMs: 200 });

      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(true);
      expect(abortedAt).toHaveLength(1);
      expect(abortedAt[0]!).toBeGreaterThanOrEqual(190);
    });

    test("a call that answers in time is never aborted", async () => {
      await seedLive(TENANT_A);

      const signals: AbortSignal[] = [];
      const youtube = refresher((input) => {
        signals.push(input.signal);

        return failed("PROVIDER_DOWN");
      });

      await runJob([youtube], { callDeadlineMs: 5_000 });

      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
    });

    test("a rotating refresher's FIRST call is aborted before its second begins, so the same token is never in two requests at once", async () => {
      const live = await seedLive(TENANT_A);
      const signals: AbortSignal[] = [];
      const seen: { firstAbortedWhenSecondStarted: boolean | null } = {
        firstAbortedWhenSecondStarted: null
      };
      const youtube = refresher(
        (input, call) => {
          signals.push(input.signal);

          if (call === 2) {
            seen.firstAbortedWhenSecondStarted = signals[0]!.aborted;
          }

          return new Promise<TokenRefreshResult>(() => {});
        },
        { rotatesRefreshToken: true }
      );

      const summary = await runJob([youtube], { callDeadlineMs: 150 });

      expect(youtube.calls).toHaveLength(2);
      expect(seen.firstAbortedWhenSecondStarted).toBe(true);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(summary.totals.reauthorisationRequired).toBe(1);
      expect((await connectionRow(live.id)).grant_state).toBe("expired");
    });

    test("a refresher that honours the abort by REJECTING is still a deadline passed (REFRESH_TIMEOUT), not an error", async () => {
      await seedLive(TENANT_A);

      const youtube = refresher(
        (input) =>
          whenAborted<TokenRefreshResult>(input, (_resolve, reject) =>
            reject(new Error("AbortError quoting EAAGTOKENFRAGMENT0123456789"))
          ),
        { failureCodes: ["PROVIDER_DOWN"] }
      );
      const summary = await runJob([youtube], { callDeadlineMs: 150 });
      const rows = await auditOf(TENANT_A);

      expect(summary.totals.errors).toBe(0);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.attributes).toMatchObject({ code: "REFRESH_TIMEOUT" });
      expect(JSON.stringify(rows)).not.toContain("EAAGTOKENFRAGMENT");
    });
  });

  describe("L6: an unexpected error on one connection is a closed tuple", () => {
    /** A store whose `put` fails with a message that quotes both tokens. */
    const leakyStore: SecretStorePort = {
      put: () => {
        throw new Error(`boom ${NEW_ACCESS} ${OLD_ACCESS} ${OLD_REFRESH}`);
      },
      replace: (...args) => store.replace(...args),
      resolve: (...args) => store.resolve(...args),
      remove: (...args) => store.remove(...args)
    } as SecretStorePort;
    const ok = (): TokenRefreshResult => ({
      outcome: "refreshed",
      accessToken: NEW_ACCESS,
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
      grantedScopes: null
    });

    test("the hook receives exactly {connectionId, sqlstate} and nothing of the error", async () => {
      const live = await seedLive(TENANT_A);
      const seen: unknown[] = [];
      const summary = await runJob([refresher(ok)], {
        store: leakyStore,
        onConnectionError: (tuple) => seen.push(tuple)
      });

      expect(summary.totals.errors).toBe(1);
      expect(seen).toEqual([{ connectionId: live.id, sqlstate: "none" }]);
      expect(Object.keys(seen[0] as object).sort()).toEqual([
        "connectionId",
        "sqlstate"
      ]);
      expect(JSON.stringify(seen)).not.toContain("boom");
    });

    test("the default sink writes one structured line with that tuple and no token", async () => {
      const live = await seedLive(TENANT_A);
      const lines: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((...args) => {
        lines.push(args.map(String).join(" "));
      });

      try {
        await runJob([refresher(ok)], { store: leakyStore });
      } finally {
        spy.mockRestore();
      }

      const mine = lines.filter((line) =>
        line.includes("social_token_refresh.connection_error")
      );

      expect(mine).toHaveLength(1);

      const entry = JSON.parse(mine[0]!) as Record<string, unknown>;

      expect(entry).toMatchObject({
        level: "error",
        connectionId: live.id,
        sqlstate: "none",
        moduleKey: "channel_accounts"
      });

      const everything = lines.join("\n");

      for (const secret of [NEW_ACCESS, OLD_ACCESS, OLD_REFRESH, "boom"]) {
        expect(everything, secret).not.toContain(secret);
      }
    });
  });

  describe("L7: the REFUSED path of the real entry point, spawned", () => {
    const run = (env: Record<string, string>) => {
      const result = Bun.spawnSync(
        ["bun", "tests/fixtures/social-token-refresh-entry.ts"],
        {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            APP_ENV: "test",
            SOCIAL_PUBLISHING_ENABLED: "true",
            ...env
          },
          stdout: "pipe",
          stderr: "pipe"
        }
      );

      return {
        code: result.exitCode,
        output: `${result.stdout.toString()}${result.stderr.toString()}`
      };
    };
    const databaseName = async () =>
      (
        (await getAdminSql()`SELECT current_database() AS name`) as {
          name: string;
        }[]
      )[0]!.name;

    test("a login that is not the token role is refused AFTER a connector is composed, with no password in the output", async () => {
      const url = new URL(process.env.DATABASE_URL!);
      const refusedUrl = loginUrl(
        decodeURIComponent(url.username),
        decodeURIComponent(url.password),
        await databaseName()
      );
      const { code, output } = run({ SOCIAL_TOKEN_DATABASE_URL: refusedUrl });

      expect(code, output).toBe(1);
      expect(output).toContain("social-publishing:token-refresh REFUSED");
      expect(output).not.toContain("complete");
      expect(output).not.toContain(decodeURIComponent(url.password));
    }, 60_000);

    test("the token role itself passes the start-up checks and the run completes", async () => {
      const { code, output } = run({
        SOCIAL_TOKEN_DATABASE_URL: loginUrl(
          ROLE,
          ROLE_PASSWORD,
          await databaseName()
        )
      });

      expect(code, output).toBe(0);
      expect(output).toContain("social-publishing:token-refresh complete");
      expect(output).toContain("connectors=youtube");
      expect(output).not.toContain("REFUSED");
      expect(output).not.toContain(ROLE_PASSWORD);
    }, 60_000);

    test("a broader login next to the role's is refused before anything connects", async () => {
      const { code, output } = run({
        SOCIAL_TOKEN_DATABASE_URL: loginUrl(
          ROLE,
          ROLE_PASSWORD,
          await databaseName()
        ),
        WORKER_DATABASE_URL: process.env.DATABASE_URL!
      });

      expect(code, output).toBe(1);
      expect(output).toContain("refuses to run with another database login");
    }, 60_000);
  });
});
