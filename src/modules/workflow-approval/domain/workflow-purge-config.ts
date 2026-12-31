/**
 * How the `workflow:purge` job decides whether it may delete (Issue #1818,
 * ADR-0185 section 10 and owner decision 7).
 *
 * The job is a DRY RUN unless it is told twice. `--commit` on the command line
 * AND `WORKFLOW_PURGE_ENABLED=true` in the environment are both required to
 * delete: a crontab line that gained `--commit` on a host whose environment was
 * never switched on, and a host switched on whose crontab was never edited, are
 * both still a dry run. `--commit` WITHOUT the environment gate is refused
 * (exit 1) instead of silently counting: an operator who typed `--commit` is
 * expecting a delete and must be told it did not happen.
 *
 * `--dry-run` always wins, whatever else is present. `--tenant=<uuid>` restricts
 * the run to one tenant: the first commit run of an environment is limited to one
 * tenant by this flag (ADR-0185 owner decision 7).
 */
/**
 * How long workflow history is kept by default: a finished instance after its
 * completion, a delegation after it was revoked or ended (owner decision of
 * 1 January 2027 on Issue #1397, amending the 24 months of ADR-0185). A resource
 * floor can only lengthen it.
 *
 * The rule itself lives in SQL, as the `interval '1825 days'` literal of
 * `sql/1480`: the database decides, not the job. This constant is the named twin
 * of that literal; a test compares the two, and `security:readiness` pins the
 * function bodies. Changing the period is a new migration and an owner decision.
 */
export const WORKFLOW_PURGE_RETENTION_DAYS = 1825;

/**
 * How long a legal hold that was RELEASED keeps holding the purge (owner decision
 * of 17 December 2026, Issue #1818: the audit of PR #1920 asked for a period in
 * which the trace of a release can be read before the data it freed is
 * destroyed). Measured against the database-stamped `released_at` of the hold.
 *
 * The rule itself lives in SQL, as the `interval '30 days'` literal of
 * `awcms_workflow_instance_purge_eligible` and
 * `awcms_workflow_delegation_purge_eligible` (sql/956): the database decides, not
 * the job. This constant is the documented, named twin of that literal; the
 * `security:readiness` pin and the tests compare it with the function bodies, so
 * changing one without the other turns a check red. Changing the period is a new
 * migration (the functions are replaced) and an owner decision, never a config
 * value.
 */
export const WORKFLOW_PURGE_LEGAL_HOLD_RELEASE_GRACE_DAYS = 30;

export type WorkflowPurgeMode =
  | {
      kind: "run";
      dryRun: boolean;
      onlyTenantId: string | undefined;
    }
  | { kind: "refused"; reason: string };

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isWorkflowPurgeEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (env.WORKFLOW_PURGE_ENABLED ?? "").trim().toLowerCase() === "true";
}

export function resolveWorkflowPurgeMode(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env
): WorkflowPurgeMode {
  const tenantFlags = argv.filter((arg) => arg.startsWith("--tenant"));
  let onlyTenantId: string | undefined;

  if (tenantFlags.length > 1) {
    return { kind: "refused", reason: "--tenant may be given only once." };
  }

  if (tenantFlags.length === 1) {
    const flag = tenantFlags[0]!;
    const value = flag.startsWith("--tenant=") ? flag.slice(9) : "";

    if (!UUID_SHAPE.test(value)) {
      return {
        kind: "refused",
        reason: "--tenant must be written --tenant=<tenant uuid>."
      };
    }

    onlyTenantId = value.toLowerCase();
  }

  const commit = argv.includes("--commit");
  const dryRunFlag = argv.includes("--dry-run");

  if (commit && !dryRunFlag && !isWorkflowPurgeEnabled(env)) {
    return {
      kind: "refused",
      reason:
        "--commit was given but WORKFLOW_PURGE_ENABLED is not true; nothing was deleted. Set the environment gate on purpose, after reading a dry-run report (ADR-0185 owner decision 7)."
    };
  }

  return {
    kind: "run",
    dryRun: dryRunFlag || !commit,
    onlyTenantId
  };
}
