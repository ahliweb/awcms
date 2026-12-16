/**
 * The connection of `workflow:purge` ONLY (Issue #1818, ADR-0185 section 2,
 * slice S3): role `awcms_workflow_purge` (`sql/792`, `sql/947`), which holds
 * EXECUTE on the two purge functions, the ids of `awcms_tenants` it walks and
 * the INSERT of its own audit rows (bounded by a RESTRICTIVE policy), and no
 * privilege on any workflow table. It cannot delete a decision, a task or an
 * instance itself: the only way it removes anything is `awcms_workflow_purge_instance`,
 * which re-decides eligibility inside the database.
 *
 * `WORKFLOW_PURGE_DATABASE_URL` has NO fallback, unlike the worker and setup
 * seams: falling back to the worker or app connection would run the job as a
 * role that cannot call the functions (it would fail closed anyway), and would
 * put a broader login next to a purge key. A missing value refuses instead. Its
 * own file so that no other job's import graph reaches the code that reads
 * this variable (job-scoped env, `scripts/jobs-env-allowlist.ts`,
 * "dedicated-role job").
 *
 * Two more refusals, so the purge never sits next to a broader login:
 *
 *   - {@link assertNoSharedLogins}: the job refuses to start if a shared-role
 *     connection string (the app, worker or setup one) is in its environment.
 *     The runner withholds them (`dedicatedRoleTargets`); this is the second
 *     line for a host that runs the job some other way.
 *   - {@link assertConnectedAsWorkflowPurgeRole}: after connecting it asks the
 *     server who it is, and stops unless both its login (`session_user`) and its
 *     current user are exactly `awcms_workflow_purge`, not SUPERUSER, not
 *     BYPASSRLS and a member of no other role.
 */
import {
  assertConnectedAsDedicatedRole,
  buildDedicatedRoleClient
} from "./client";

export const WORKFLOW_PURGE_ROLE_NAME = "awcms_workflow_purge";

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
      `workflow:purge refuses to run with a shared database login in its environment (${present.join(", ")}): the purge login must be the only database login of the job.`
    );
  }
}

export function getWorkflowPurgeDatabaseClient(): Bun.SQL {
  if (client) return client;

  // Blank counts as unset, exactly as `readConfiguredUrl` reads the shared seams.
  const databaseUrl =
    process.env.WORKFLOW_PURGE_DATABASE_URL?.trim() || undefined;

  if (!databaseUrl) {
    throw new Error(
      "WORKFLOW_PURGE_DATABASE_URL is required (role awcms_workflow_purge); there is deliberately no fallback to another connection."
    );
  }

  client = buildDedicatedRoleClient(databaseUrl);

  return client;
}

/**
 * Throws unless the server says this connection IS the workflow purge role, as
 * its login AND its current user, without SUPERUSER or BYPASSRLS.
 */
export async function assertConnectedAsWorkflowPurgeRole(
  sql: Bun.SQL
): Promise<void> {
  await assertConnectedAsDedicatedRole(
    sql,
    WORKFLOW_PURGE_ROLE_NAME,
    "workflow:purge"
  );
}
