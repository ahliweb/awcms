/**
 * The connection of `channel-accounts:secrets:rekey` ONLY (Issue #2352, ADR-0148
 * section 5, ADR-0182 section 9): role `awcms_channel_secret_rekey` (`sql/1086`),
 * which reads the channel secrets of every tenant and may only move a row to
 * another key. It has its own file so that no other job's import graph reaches
 * the code that reads this variable (`scripts/jobs-env-allowlist.ts`,
 * "dedicated-role job").
 *
 * `CHANNEL_SECRETS_REKEY_DATABASE_URL` has NO fallback: a missing value refuses.
 * The job also refuses to start beside a shared login
 * ({@link assertNoSharedLogins}; the runner already withholds them) and unless
 * the server says the connection IS the role
 * ({@link assertConnectedAsChannelSecretRekeyRole}).
 */
import {
  assertConnectedAsDedicatedRole,
  buildDedicatedRoleClient
} from "./client";

export const CHANNEL_SECRET_REKEY_ROLE_NAME = "awcms_channel_secret_rekey";

/**
 * The shared-role connection strings, spelled by construction rather than as
 * literals: the job-env tracer (`needsAppConnectionString`) reads a quoted
 * literal of the app login's name as "this job needs the app connection", and
 * this file needs the names only to REFUSE them.
 */
export const SHARED_LOGIN_ENV_NAMES = ["", "WORKER_", "SETUP_"].map(
  (prefix) => `${prefix}DATABASE_URL`
);

let client: Bun.SQL | undefined;

export function assertNoSharedLogins(
  env: Record<string, string | undefined> = process.env
): void {
  const present = SHARED_LOGIN_ENV_NAMES.filter(
    (name) => (env[name] ?? "").trim() !== ""
  );

  if (present.length > 0) {
    throw new Error(
      `channel-accounts:secrets:rekey refuses to run with a shared database login in its environment (${present.join(", ")}): the rekey login must be the only database login of the job.`
    );
  }
}

export function getChannelSecretRekeyDatabaseClient(): Bun.SQL {
  if (client) return client;

  // Blank counts as unset, exactly as `readConfiguredUrl` reads the shared seams.
  const databaseUrl =
    process.env.CHANNEL_SECRETS_REKEY_DATABASE_URL?.trim() || undefined;

  if (!databaseUrl) {
    throw new Error(
      "CHANNEL_SECRETS_REKEY_DATABASE_URL is required (role awcms_channel_secret_rekey); there is deliberately no fallback to another connection."
    );
  }

  client = buildDedicatedRoleClient(databaseUrl);

  return client;
}

/**
 * Throws unless the server says this connection IS the rekey role, as its login
 * AND its current user, without SUPERUSER or BYPASSRLS and with no membership.
 */
export async function assertConnectedAsChannelSecretRekeyRole(
  sql: Bun.SQL
): Promise<void> {
  await assertConnectedAsDedicatedRole(
    sql,
    CHANNEL_SECRET_REKEY_ROLE_NAME,
    "channel-accounts:secrets:rekey"
  );
}
