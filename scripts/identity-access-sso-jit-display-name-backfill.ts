#!/usr/bin/env bun
/**
 * identity-access-sso-jit-display-name-backfill.ts — `bun run
 * identity-access:sso-jit-display-name:backfill`.
 *
 * SSO JIT provisioning used to store the login email as the profile's display
 * name (Issue #1901), so every such user showed up in directory screens, and in
 * their search, under their plain address. New provisioning no longer does
 * that; this repairs the rows it already wrote.
 *
 * DRY-RUN BY DEFAULT. Pass `--commit` to write. Only a profile whose name is
 * still exactly its account's login identifier, that was never edited, and whose
 * account was created by the SSO JIT path is rewritten, to a neutral
 * placeholder. Each rewrite is audited without any value. Safe to re-run.
 *
 * `--tenant <code>` limits the pass to one tenant, for a staged rollout.
 * Only `active` tenants are visited; `--include-suspended` adds suspended ones.
 *
 * Runs as the application role (`DATABASE_URL`), under row-level security.
 */
import { getDatabaseClient } from "../src/lib/database/client";
import { runSsoJitDisplayNameBackfill } from "../src/modules/identity-access/application/sso-jit-display-name-backfill-job";

function parseArgs(argv: string[]): {
  commit: boolean;
  tenantCode?: string;
  includeSuspended: boolean;
} {
  const commit = argv.includes("--commit");
  const includeSuspended = argv.includes("--include-suspended");
  const tenantIndex = argv.indexOf("--tenant");
  const tenantCode =
    tenantIndex >= 0 ? (argv[tenantIndex + 1] ?? undefined) : undefined;

  if (tenantIndex >= 0 && (!tenantCode || tenantCode.startsWith("--"))) {
    throw new Error("--tenant requires a tenant code.");
  }

  return { commit, tenantCode, includeSuspended };
}

const { commit, tenantCode, includeSuspended } = parseArgs(
  process.argv.slice(2)
);

const result = await runSsoJitDisplayNameBackfill(getDatabaseClient(), {
  commit,
  tenantCode,
  includeSuspended
});

const mode = commit ? "COMMIT" : "DRY-RUN";
console.log(
  `identity-access:sso-jit-display-name:backfill ${mode} — ${result.tenants.length} tenant(s) scanned, ${result.totalAffected} profile(s) ${commit ? "rewritten" : "would be rewritten"}.`
);

for (const tenant of result.tenants) {
  if (tenant.error) {
    console.log(
      `  ${tenant.tenantCode}: FAILED (${tenant.error}${tenant.sqlState ? `, SQLSTATE ${tenant.sqlState}` : ""}).`
    );
    continue;
  }

  if (tenant.affected > 0) {
    console.log(
      `  ${tenant.tenantCode}: ${commit ? "rewrote" : "would rewrite"} ${tenant.affected}.`
    );
  }
}

if (!commit && result.totalAffected > 0) {
  console.log("\nRe-run with --commit to apply.");
}

if (result.failedTenants > 0) {
  process.exitCode = 1;
}
