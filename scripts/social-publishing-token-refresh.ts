/**
 * social-publishing-token-refresh.ts — `bun run social-publishing:token-refresh`.
 *
 * ADR-0174 slice S3 (Issue #1473). Internal job, run on a schedule, never
 * exposed over HTTP. For every `active` tenant, one pass of
 * `runTokenRefreshForTenant`: keep the live social connections ahead of expiry
 * (select those expiring inside the refresh window, lease, refresh through the
 * connector with NO transaction open, swap the tokens atomically), back off or
 * end the grant on failure, one audit row per failure.
 *
 * ## It runs as its own role, `awcms_social_token` (ADR-0174 section 1)
 *
 * The same role and login as `social-publishing:token-exchange`, through
 * `SOCIAL_TOKEN_DATABASE_URL` with NO fallback, delivered by the job-only
 * secret file on the host (never the web container). It refuses to start when
 * another database login (app, worker, setup, or the publish dispatcher's) is
 * in its environment, and when the server says the connection is not exactly
 * that role (login and current user, no SUPERUSER, no BYPASSRLS, a member of no
 * role). The runner withholds the shared logins from it
 * (`dedicatedRoleTargets`).
 *
 * ## When it does nothing
 *
 *   - `SOCIAL_PUBLISHING_ENABLED` is not `"true"`: skipped, exit 0, no
 *     connection opened (safe on every profile, offline/LAN included);
 *   - no refresher is composed: skipped, exit 0, no connection opened. Only
 *     Instagram registers one (`social-token-refreshers.ts`, Issue #1147, behind
 *     `SOCIAL_TOKEN_INSTAGRAM_ENABLED` and refused in production): Facebook Page
 *     tokens have no refresh, and each remaining provider's connector adds its
 *     own.
 *
 * ## One run at a time, and failures stay local
 *
 * A session advisory lock makes the run exclusive across hosts. A tenant whose
 * pass throws is logged for THAT tenant and the others continue (audit lesson
 * 7); the process exits non-zero when any tenant or any connection failed
 * unexpectedly, or a switched-on connector could not be composed, or a
 * configured window or interval is invalid. A provider REFUSING a refresh, and
 * a grant that ends, are ordinary audited outcomes, not job failures.
 */
import {
  assertConnectedAsSocialTokenRole,
  assertNoBroaderLogins,
  getSocialTokenDatabaseClient,
  isSocialTokenLoginConfigured
} from "../src/lib/database/social-token-client";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import {
  acquireAdvisoryLock,
  type AdvisoryLockHandle
} from "../src/lib/jobs/advisory-lock";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { defaultSecretStore } from "../src/modules/channel-accounts/application/secret-store";
import {
  formatTokenHealthLine,
  mergeExpiryCounts,
  probeTokenExpiryBuckets,
  recordTokenExpiryGauges,
  recordTokenExpiryProbeFailures,
  type TokenExpiryCounts
} from "../src/modules/channel-accounts/application/token-metrics";
import {
  runTokenRefreshForTenant,
  type TenantRefreshResult
} from "../src/modules/channel-accounts/application/token-refresh-run";
import { isSocialPublishingEnabled } from "../src/modules/social-publishing/domain/social-publishing-constants";
import { buildSocialTokenHttp } from "../src/modules/social-publishing/infrastructure/social-token-http";
import {
  composeTokenRefreshers,
  resolveRefreshPolicy,
  type TokenRefresherFactory
} from "../src/modules/social-publishing/infrastructure/social-token-refreshers";

/** The run-wide lock name (`src/lib/jobs/advisory-lock.ts` derives the key). */
export const TOKEN_REFRESH_LOCK_NAME = "social-publishing:token-refresh";

type TenantRow = { id: string };

export type TokenRefreshJobSummary = {
  tenants: number;
  failedTenants: number;
  totals: TenantRefreshResult;
  /**
   * The live social grants this run saw, by provider and days-to-expiry bucket
   * (ADR-0174 section 4, slice S4), summed across the tenants it visited. Only
   * meaningful when `probeFailures` is 0.
   */
  expiry: TokenExpiryCounts;
  /**
   * Tenants whose expiry probe failed. When above 0 the snapshot is UNKNOWN: the
   * gauge is not set, the failure counter is, the log line says "unknown", and
   * the exit code is non-zero (an operator must look: monitoring is blind).
   * Refreshing is unaffected: the tenant's pass ran before its probe.
   */
  probeFailures: number;
};

/**
 * Every active tenant, each in isolation. Exported for the integration test,
 * which runs it on a real login as the role.
 */
export async function runTokenRefreshJob(
  sql: Bun.SQL,
  options: Omit<Parameters<typeof runTokenRefreshForTenant>[2], "store"> & {
    store?: Parameters<typeof runTokenRefreshForTenant>[2]["store"];
    onTenantFailure?: (tenantId: string, error: unknown) => void;
    /** The expiry probe of one tenant failed (not a refresh failure: the job goes on, but the snapshot is unknown and the exit code non-zero). */
    onProbeFailure?: (tenantId: string, error: unknown) => void;
    /** Tests only: replaces the expiry probe, to make it fail. */
    probeExpiry?: (tx: Bun.SQL, tenantId: string) => Promise<TokenExpiryCounts>;
  }
): Promise<TokenRefreshJobSummary> {
  const tenants = (await sql`
    SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
  `) as TenantRow[];
  const totals: TenantRefreshResult = {
    attempted: 0,
    refreshed: 0,
    failed: 0,
    reauthorisationRequired: 0,
    leaseLost: 0,
    providersSkipped: 0,
    errors: 0
  };
  const expiry: TokenExpiryCounts = new Map();
  let failedTenants = 0;
  let probeFailures = 0;

  for (const tenant of tenants) {
    try {
      const result = await runTokenRefreshForTenant(sql, tenant.id, {
        ...options,
        store: options.store ?? defaultSecretStore
      });

      for (const key of Object.keys(totals) as (keyof TenantRefreshResult)[]) {
        totals[key] += result[key];
      }
    } catch (error) {
      // tx-swallow-ok: no transaction is open here (pooled `sql`); the tenant
      // pass's own transactions rolled back as a whole.
      failedTenants += 1;
      options.onTenantFailure?.(tenant.id, error);
    }

    // Read AFTER the tenant's pass, so the picture includes what this run just
    // refreshed or ended. A probe that fails never stops the refreshing of the
    // next tenant, but it makes the snapshot UNKNOWN (counted below).
    try {
      mergeExpiryCounts(
        expiry,
        await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            (options.probeExpiry ?? probeTokenExpiryBuckets)(tx, tenant.id),
          { workClass: "background_sync" }
        )
      );
    } catch (error) {
      // tx-swallow-ok: no transaction is open here (pooled `sql`); the probe's
      // own read-only transaction rolled back as a whole.
      probeFailures += 1;
      options.onProbeFailure?.(tenant.id, error);
    }
  }

  // Fail-closed: a snapshot with a tenant missing is not a snapshot. A gauge of
  // zeros would read "no grant is expiring" while that tenant's grants were
  // never looked at, so the gauge is left alone and the blindness is counted.
  if (probeFailures > 0) recordTokenExpiryProbeFailures(probeFailures);
  else recordTokenExpiryGauges(expiry);

  return {
    tenants: tenants.length,
    failedTenants,
    totals,
    expiry,
    probeFailures
  };
}

/**
 * Non-zero when anything failed that an operator must look at: a tenant pass
 * that threw, a connection whose swap was refused, a switched-on connector that
 * could not be composed, an invalid window or interval, or a days-to-expiry
 * probe that failed (the refreshing was unaffected, but monitoring is blind).
 */
export function tokenRefreshExitCode(
  summary: TokenRefreshJobSummary,
  refusals: number
): 0 | 1 {
  return summary.failedTenants > 0 ||
    summary.totals.errors > 0 ||
    summary.probeFailures > 0 ||
    refusals > 0
    ? 1
    : 0;
}

/**
 * The one injection seam of the entry point (issue #1778, audit L7): the
 * connectors to compose. No connector registers a refresher yet, so without
 * the seam the `current_user` refusal below is unreachable and nothing could
 * prove the REFUSED path of the REAL entry point. It is an ARGUMENT, never the
 * environment: nothing an operator or an attacker can set at deploy time turns
 * a connector on; only code that imports `main` (the test entry in
 * `tests/fixtures/social-token-refresh-entry.ts`) can pass a factory.
 */
export type TokenRefreshMainSeam = {
  factories?: readonly TokenRefresherFactory[];
};

export async function main(seam: TokenRefreshMainSeam = {}): Promise<void> {
  if (!isSocialPublishingEnabled()) {
    console.log(
      "social-publishing:token-refresh skipped — SOCIAL_PUBLISHING_ENABLED is not true"
    );

    return;
  }

  const { policy, problems } = resolveRefreshPolicy(process.env);

  for (const problem of problems) {
    console.error(`social-publishing:token-refresh refused — ${problem}`);
  }

  if (problems.length > 0) {
    process.exitCode = 1;

    return;
  }

  // The refusal comes BEFORE the "nothing to do" skip: a login configured next
  // to another database login is a misconfiguration that must be visible even
  // while no connector is composed (the runner withholds the shared logins, so
  // this only ever fires on a hand-started or mis-provisioned run).
  if (isSocialTokenLoginConfigured()) {
    try {
      assertNoBroaderLogins(process.env, "social-publishing:token-refresh");
    } catch (error) {
      // tx-swallow-ok: no transaction is open here (a start-up check).
      logScriptFailure("social-publishing:token-refresh REFUSED", error);
      process.exitCode = 1;

      return;
    }
  }

  const composed = composeTokenRefreshers(
    (providerKey) => buildSocialTokenHttp(process.env, providerKey),
    process.env,
    seam.factories
  );

  for (const reason of composed.refused) {
    console.error(
      `social-publishing:token-refresh connector refused — ${reason}`
    );
  }

  if (composed.refreshers.length === 0) {
    console.log(
      "social-publishing:token-refresh skipped — no refresher is composed (no connector switched on)"
    );

    if (composed.refused.length > 0) process.exitCode = 1;

    return;
  }

  let sql: Bun.SQL;

  try {
    sql = getSocialTokenDatabaseClient();
    await assertConnectedAsSocialTokenRole(
      sql,
      "social-publishing:token-refresh"
    );
  } catch (error) {
    // tx-swallow-ok: no transaction is open here (pooled `sql`, a start-up check).
    logScriptFailure("social-publishing:token-refresh REFUSED", error);
    process.exitCode = 1;

    return;
  }

  const correlationId = crypto.randomUUID();
  let lock: AdvisoryLockHandle | null = null;

  try {
    lock = await acquireAdvisoryLock(sql, TOKEN_REFRESH_LOCK_NAME);

    if (lock === null) {
      console.log(
        "social-publishing:token-refresh skipped — another run holds the lock"
      );

      return;
    }

    const summary = await runTokenRefreshJob(sql, {
      refreshers: composed.refreshers,
      correlationId,
      windowSeconds: policy.windowSeconds,
      retrySeconds: policy.retrySeconds,
      onTenantFailure: (_tenantId, error) =>
        logScriptFailure(
          "social-publishing:token-refresh tenant pass FAILED",
          error
        ),
      onProbeFailure: (_tenantId, error) =>
        logScriptFailure(
          "social-publishing:token-refresh expiry probe FAILED (the snapshot is unknown; refreshing is unaffected)",
          error
        )
    });
    const t = summary.totals;

    console.log(
      `social-publishing:token-refresh complete — correlationId=${correlationId} ` +
        `tenants=${summary.tenants} failedTenants=${summary.failedTenants} ` +
        `connectors=${composed.refreshers.map((r) => r.provider).join(",")} ` +
        `windowSeconds=${policy.windowSeconds} retrySeconds=${policy.retrySeconds} ` +
        `attempted=${t.attempted} refreshed=${t.refreshed} failed=${t.failed} ` +
        `reauthorisationRequired=${t.reauthorisationRequired} leaseLost=${t.leaseLost} ` +
        `providersSkipped=${t.providersSkipped} errors=${t.errors}`
    );
    console.log(
      `social-publishing:token-refresh health — ${formatTokenHealthLine(summary.expiry, summary.probeFailures)}`
    );

    if (tokenRefreshExitCode(summary, composed.refused.length) !== 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    // tx-swallow-ok: no transaction is open here (pooled `sql`); every tenant
    // transaction rolled back as a whole.
    logScriptFailure("social-publishing:token-refresh FAILED", error);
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
