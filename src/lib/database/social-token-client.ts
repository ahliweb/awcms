/**
 * The connection of the two social token jobs ONLY,
 * `social-publishing:token-exchange` (ADR-0174 slice S2) and
 * `social-publishing:token-refresh` (slice S3), Issue #1473: role
 * `awcms_social_token` (`sql/479`, `sql/482`, `sql/670`), which may read a
 * social hand-off and the tokens of live social connections, write provider
 * tokens, the connections derived from a grant and the refresh swap, and
 * nothing of the WhatsApp, Mailketing or Telegram credentials. The two jobs
 * share the role and this file (one login, one pool per process), and each
 * checks it is that role before it does anything.
 *
 * `SOCIAL_TOKEN_DATABASE_URL` has NO fallback: falling back would run the job
 * as `awcms_app` (every channel secret of every tenant) or `awcms_worker`
 * (every WhatsApp sender credential) next to the channel key ring and the app
 * secret this job holds. Its own file, so that no other job's import graph
 * reaches the code that reads it (job-scoped env, `scripts/jobs-env-allowlist.ts`,
 * "dedicated-role job").
 *
 * Two more refusals, as for the publish dispatcher:
 *
 *   - {@link assertNoBroaderLogins}: the job refuses to start if a shared-role
 *     connection string (app, worker, setup) or another dedicated job's login
 *     (the publish dispatcher's, whose role must never sit next to minting
 *     authority, ADR-0174 "separation of authority") is in its environment.
 *   - {@link assertConnectedAsSocialTokenRole}: the server must say the login
 *     AND the current user are exactly `awcms_social_token`, not SUPERUSER,
 *     not BYPASSRLS and a member of no other role.
 */
import {
  assertConnectedAsDedicatedRole,
  buildDedicatedRoleClient
} from "./client";

export const SOCIAL_TOKEN_ROLE_NAME = "awcms_social_token";

/**
 * The logins this job must not hold, spelled by construction rather than as
 * literals: the job-env tracer reads a quoted literal of the app login's name
 * as "this job needs the app connection", and this file needs the names only
 * to REFUSE them.
 */
export const BROADER_LOGIN_ENV_NAMES = [
  "",
  "WORKER_",
  "SETUP_",
  "SOCIAL_PUBLISHING_",
  "TELEGRAM_ENGAGEMENT_"
].map((prefix) => `${prefix}DATABASE_URL`);

let client: Bun.SQL | undefined;

/** The two jobs that connect as the token role; a message names the one that refused. */
export type SocialTokenJob =
  "social-publishing:token-exchange" | "social-publishing:token-refresh";

export function assertNoBroaderLogins(
  env: Record<string, string | undefined> = process.env,
  job: SocialTokenJob = "social-publishing:token-exchange"
): void {
  const present = BROADER_LOGIN_ENV_NAMES.filter(
    (name) => (env[name] ?? "").trim() !== ""
  );

  if (present.length > 0) {
    throw new Error(
      `${job} refuses to run with another database login in its environment (${present.join(", ")}): next to the channel key ring and the app secret it would be broader than the social token role.`
    );
  }
}

/** Whether the token role's login is configured at all (blank counts as unset). */
export function isSocialTokenLoginConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (env.SOCIAL_TOKEN_DATABASE_URL?.trim() ?? "") !== "";
}

export function getSocialTokenDatabaseClient(): Bun.SQL {
  if (client) return client;

  const databaseUrl =
    process.env.SOCIAL_TOKEN_DATABASE_URL?.trim() || undefined;

  if (!databaseUrl) {
    throw new Error(
      "SOCIAL_TOKEN_DATABASE_URL is required (role awcms_social_token); there is deliberately no fallback to another connection."
    );
  }

  client = buildDedicatedRoleClient(databaseUrl);

  return client;
}

/** Throws unless the server says this connection IS the social token role (login and current user). */
export async function assertConnectedAsSocialTokenRole(
  sql: Bun.SQL,
  job: SocialTokenJob = "social-publishing:token-exchange"
): Promise<void> {
  await assertConnectedAsDedicatedRole(sql, SOCIAL_TOKEN_ROLE_NAME, job);
}
