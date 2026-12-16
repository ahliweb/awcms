/**
 * The connection of `crm-leads:contacts:rekey` ONLY (Issue #1683, ADR-0153
 * section 5, ADR-0182 section 9): role `awcms_crm_lead_rekey` (`sql/954`), which
 * reads the live contact points of every tenant column by column and may rewrite
 * exactly `value_encrypted` and `value_hash` of a live row (floored by
 * RESTRICTIVE policies and by the value-bounded exception in the guard trigger).
 * It holds no privilege on any other table except the bounded INSERT of its own
 * audit rows (one per tenant run, counts only, `sql/954`).
 *
 * `CRM_LEADS_REKEY_DATABASE_URL` has NO fallback, unlike the worker and setup
 * seams: falling back to the app or worker connection would run the job as a
 * role that cannot write a contact value (the guard trigger refuses it), and
 * would put a broader login next to both key rings. A missing value refuses
 * instead. Its own file so that no other job's import graph reaches the code
 * that reads this variable (job-scoped env, `scripts/jobs-env-allowlist.ts`,
 * "dedicated-role job").
 *
 * Two more refusals, so the job never sits next to a broader login:
 *
 *   - {@link assertNoSharedLogins}: the job refuses to start if a shared-role
 *     connection string (the app, worker or setup one) is in its environment.
 *     The runner withholds them (`dedicatedRoleTargets`); this is the second
 *     line for a host that runs the job some other way.
 *   - {@link assertConnectedAsCrmLeadRekeyRole}: after connecting it asks the
 *     server who it is, and stops unless both its login (`session_user`) and its
 *     current user are exactly `awcms_crm_lead_rekey`, not SUPERUSER, not
 *     BYPASSRLS and a member of no other role.
 */
import {
  assertConnectedAsDedicatedRole,
  buildDedicatedRoleClient
} from "./client";

export const CRM_LEAD_REKEY_ROLE_NAME = "awcms_crm_lead_rekey";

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
      `crm-leads:contacts:rekey refuses to run with a shared database login in its environment (${present.join(", ")}): the rekey login must be the only database login of the job.`
    );
  }
}

export function getCrmLeadRekeyDatabaseClient(): Bun.SQL {
  if (client) return client;

  // Blank counts as unset, exactly as `readConfiguredUrl` reads the shared seams.
  const databaseUrl =
    process.env.CRM_LEADS_REKEY_DATABASE_URL?.trim() || undefined;

  if (!databaseUrl) {
    throw new Error(
      "CRM_LEADS_REKEY_DATABASE_URL is required (role awcms_crm_lead_rekey); there is deliberately no fallback to another connection."
    );
  }

  client = buildDedicatedRoleClient(databaseUrl);

  return client;
}

/**
 * Throws unless the server says this connection IS the rekey role, as its login
 * AND its current user, without SUPERUSER or BYPASSRLS and with no membership.
 */
export async function assertConnectedAsCrmLeadRekeyRole(
  sql: Bun.SQL
): Promise<void> {
  await assertConnectedAsDedicatedRole(
    sql,
    CRM_LEAD_REKEY_ROLE_NAME,
    "crm-leads:contacts:rekey"
  );
}
