/**
 * social-publishing-token-exchange.ts — `bun run social-publishing:token-exchange`.
 *
 * ADR-0174 slice S2 (Issue #1473). Internal job, run on a schedule, never
 * exposed over HTTP. For every `active` tenant, one pass of
 * `runTokenExchangeForTenant`: fail the hand-offs a crashed run left claimed,
 * exchange up to ten new hand-offs of the switched-on connectors (provider I/O
 * outside any transaction), and run the 24-hour unclaimed-Page sweep.
 *
 * ## It runs as its own role, `awcms_social_token` (ADR-0174 section 1)
 *
 * Connected through `SOCIAL_TOKEN_DATABASE_URL`, with NO fallback. It refuses
 * to start when another database login (app, worker, setup, or the publish
 * dispatcher's) is in its environment, and when the server says the connection
 * is not exactly that role (login and current user, no SUPERUSER, no
 * BYPASSRLS, a member of no role). The runner withholds the shared logins from
 * it (`dedicatedRoleTargets`).
 *
 * ## When it does nothing
 *
 *   - `SOCIAL_PUBLISHING_ENABLED` is not `"true"`: skipped, exit 0, no
 *     connection opened (safe on every profile, offline/LAN included);
 *   - `SOCIAL_TOKEN_DATABASE_URL` is not configured and no connector is
 *     switched on: skipped, exit 0 (the token role is not activated on this
 *     deployment; nothing can have produced a hand-off it would process).
 *
 * Every connector is off by default (`SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED`),
 * and the Facebook one is refused in production (owner decision Q10). With no
 * connector composed the job still runs the orphan clean-up and the unclaimed
 * sweep, which call no provider.
 *
 * ## One run at a time, and failures stay local
 *
 * A session advisory lock (`src/lib/jobs/advisory-lock.ts`) makes the run exclusive
 * across hosts: while it is held no other run is mid-exchange, which is what
 * lets step 1 treat a claimed, unfinished hand-off as an orphan. A tenant
 * whose pass throws is logged for THAT tenant and the others continue (audit
 * lesson 7); the process exits non-zero when any tenant or any connection
 * failed unexpectedly, or a switched-on connector could not be composed.
 */
import { ssrfSafeFetch } from "../src/lib/auth/ssrf-guard";
import {
  assertConnectedAsSocialTokenRole,
  assertNoBroaderLogins,
  getSocialTokenDatabaseClient,
  isSocialTokenLoginConfigured
} from "../src/lib/database/social-token-client";
import {
  acquireAdvisoryLock,
  type AdvisoryLockHandle
} from "../src/lib/jobs/advisory-lock";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { defaultSecretStore } from "../src/modules/channel-accounts/application/secret-store";
import {
  runTokenExchangeForTenant,
  type TenantExchangeResult
} from "../src/modules/channel-accounts/application/token-exchange-run";
import { resolveChannelOAuthRedirectUri } from "../src/modules/channel-accounts/domain/channel-accounts-config";
import type { SocialPublishHttp } from "../src/modules/social-publishing/domain/social-publish-adapter";
import { isSocialPublishingEnabled } from "../src/modules/social-publishing/domain/social-publishing-constants";
import {
  composeTokenExchangers,
  isSocialTokenFacebookExchangeEnabled,
  isSocialTokenInstagramEnabled
} from "../src/modules/social-publishing/infrastructure/social-token-exchangers";

/** The run-wide lock name (`src/lib/jobs/advisory-lock.ts` derives the key). */
export const TOKEN_EXCHANGE_LOCK_NAME = "social-publishing:token-exchange";

const PROVIDER_CALL_TIMEOUT_MS = 15_000;

/**
 * The only network primitive an exchanger has: `ssrfSafeFetch`, no redirects
 * (the shared guard would forward a bearer header to a redirect target), a
 * bounded total timeout and response size.
 */
export function buildExchangeHttp(env: NodeJS.ProcessEnv): SocialPublishHttp {
  return (url, init) =>
    ssrfSafeFetch(url, {
      timeoutMs: PROVIDER_CALL_TIMEOUT_MS,
      maxRedirects: 0,
      maxResponseBytes: 1_000_000,
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      env
    });
}

type TenantRow = { id: string };

export type TokenExchangeJobSummary = {
  tenants: number;
  failedTenants: number;
  totals: TenantExchangeResult;
};

/**
 * Every active tenant, each in isolation. Exported for the integration test,
 * which runs it on a real login as the role.
 */
export async function runTokenExchangeJob(
  sql: Bun.SQL,
  options: Omit<Parameters<typeof runTokenExchangeForTenant>[2], "store"> & {
    store?: Parameters<typeof runTokenExchangeForTenant>[2]["store"];
    onTenantFailure?: (tenantId: string, error: unknown) => void;
  }
): Promise<TokenExchangeJobSummary> {
  const tenants = (await sql`
    SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
  `) as TenantRow[];
  const totals: TenantExchangeResult = {
    orphansFailed: 0,
    claimed: 0,
    derivedConnections: 0,
    activated: 0,
    failed: 0,
    connectionsRevoked: 0,
    endedGrantsErased: 0,
    errors: 0
  };
  let failedTenants = 0;

  for (const tenant of tenants) {
    try {
      const result = await runTokenExchangeForTenant(sql, tenant.id, {
        ...options,
        store: options.store ?? defaultSecretStore
      });

      for (const key of Object.keys(totals) as (keyof TenantExchangeResult)[]) {
        totals[key] += result[key];
      }
    } catch (error) {
      // tx-swallow-ok: no transaction is open here (pooled `sql`); the tenant
      // pass's own transactions rolled back as a whole.
      failedTenants += 1;
      options.onTenantFailure?.(tenant.id, error);
    }
  }

  return { tenants: tenants.length, failedTenants, totals };
}

/**
 * Non-zero when anything failed that an operator must look at: a tenant pass
 * that threw, a connection whose finalising write was refused, or a
 * switched-on connector that could not be composed. A provider REFUSING an
 * exchange is an ordinary, audited outcome, not a job failure.
 */
export function tokenExchangeExitCode(
  summary: TokenExchangeJobSummary,
  refusedConnectors: number
): 0 | 1 {
  return summary.failedTenants > 0 ||
    summary.totals.errors > 0 ||
    refusedConnectors > 0
    ? 1
    : 0;
}

async function main(): Promise<void> {
  if (!isSocialPublishingEnabled()) {
    console.log(
      "social-publishing:token-exchange skipped — SOCIAL_PUBLISHING_ENABLED is not true"
    );

    return;
  }

  if (
    !isSocialTokenLoginConfigured() &&
    !isSocialTokenFacebookExchangeEnabled() &&
    !isSocialTokenInstagramEnabled()
  ) {
    console.log(
      "social-publishing:token-exchange skipped — SOCIAL_TOKEN_DATABASE_URL is not configured (the awcms_social_token role is not activated) and no connector is switched on"
    );

    return;
  }

  let sql: Bun.SQL;

  try {
    assertNoBroaderLogins();
    sql = getSocialTokenDatabaseClient();
    await assertConnectedAsSocialTokenRole(sql);
  } catch (error) {
    // tx-swallow-ok: no transaction is open here (pooled `sql`, a start-up check).
    logScriptFailure("social-publishing:token-exchange REFUSED", error);
    process.exitCode = 1;

    return;
  }

  const composed = composeTokenExchangers(buildExchangeHttp(process.env));

  for (const reason of composed.refused) {
    console.error(
      `social-publishing:token-exchange connector refused — ${reason}`
    );
  }

  const correlationId = crypto.randomUUID();
  let lock: AdvisoryLockHandle | null = null;

  try {
    // The shared job lock helper (security audit I5 of PR #1638), the same
    // one `job-runner.ts` uses, instead of a hand-rolled reserved session.
    lock = await acquireAdvisoryLock(sql, TOKEN_EXCHANGE_LOCK_NAME);

    if (lock === null) {
      console.log(
        "social-publishing:token-exchange skipped — another run holds the lock"
      );

      return;
    }

    const summary = await runTokenExchangeJob(sql, {
      exchangers: composed.exchangers,
      redirectUri: resolveChannelOAuthRedirectUri(process.env),
      correlationId,
      onTenantFailure: (_tenantId, error) =>
        logScriptFailure(
          "social-publishing:token-exchange tenant pass FAILED",
          error
        )
    });
    const t = summary.totals;

    console.log(
      `social-publishing:token-exchange complete — correlationId=${correlationId} ` +
        `tenants=${summary.tenants} failedTenants=${summary.failedTenants} ` +
        `connectors=${composed.exchangers.map((e) => e.provider).join(",") || "none"} ` +
        `orphansFailed=${t.orphansFailed} claimed=${t.claimed} ` +
        `derivedConnections=${t.derivedConnections} activated=${t.activated} ` +
        `failed=${t.failed} unclaimedRevoked=${t.connectionsRevoked} ` +
        `endedErased=${t.endedGrantsErased} errors=${t.errors}`
    );

    if (tokenExchangeExitCode(summary, composed.refused.length) !== 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    // tx-swallow-ok: no transaction is open here (pooled `sql`); every tenant
    // transaction rolled back as a whole.
    logScriptFailure("social-publishing:token-exchange FAILED", error);
    process.exitCode = 1;
  } finally {
    try {
      await lock?.release();
    } catch {
      // tx-swallow-ok: no transaction is open here (the lock's own session);
      // a session advisory lock dies with its session anyway.
    }

    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
