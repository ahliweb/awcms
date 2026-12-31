/**
 * The workflow retention purge, caller side — Issue #1818, ADR-0185 slice S3.
 *
 * A finished approval (approved, rejected, cancelled) is removed WHOLE, 1,825 days
 * after the database stamped its completion, or after the floor of its resource
 * type if longer, by `awcms_workflow_purge_instance` (`sql/795`). That function
 * is the one place that decides, inside the database and on the database clock,
 * whether an instance may go: a candidate id handed to it is a HINT, and one that
 * is young, held, referenced, pending, unknown or another tenant's answers
 * `purged = false`. Nothing in this file decides eligibility and nothing in it
 * deletes by any other route: the job role holds no table privilege to try.
 *
 * ## What this file adds on top of the functions
 *
 * - **The legal hold lock.** Every retention sweep takes the tenant's SHARED
 *   retention lock before its hold check (`src/lib/database/tenant-retention-lock.ts`,
 *   Issue #1938); here the hold check lives INSIDE the SQL function, in the same
 *   statement as the DELETE, so the wrapper takes the lock first, as its own
 *   statement, in the SAME transaction (`tests/legal-hold-sweep-serialization.test.ts`
 *   pins both functions below). A hold creator takes the exclusive form and waits
 *   for the instance in flight; a purge that starts after the hold committed sees
 *   it (`sql/947` compares the hold's `starts_at` with `clock_timestamp()`, not the
 *   transaction start, Issue #2107).
 * - **One transaction per instance** (ADR-0185 section 10), READ COMMITTED. A
 *   failure of one instance rolls back that instance only.
 * - **A keyset cursor.** A pass proposes at most {@link WORKFLOW_PURGE_BATCH_LIMIT}
 *   candidates, oldest completion first, strictly after the cursor; the cursor moves
 *   past EVERY candidate the pass saw, purged or not, so an instance that cannot be
 *   purged right now (a late reference, a lost race) never makes the next pass
 *   re-read it and cannot starve the ones behind it. The next run starts from the
 *   beginning again, so a skipped instance is retried.
 * - **Skip, not fail.** SQLSTATE 55000 (the instance guard refused: it stopped
 *   being eligible), 40001 (the purge rolled itself back: a reference appeared),
 *   23503 (a foreign key refused), 40P01, 55P03 and 57014 (lock and time bounds)
 *   mean "leave it for the next run" (ADR-0185 implementation notes of S2). Any
 *   other error ends THIS tenant's pass after the audit row of what it did, and the
 *   job reports it as a failed tenant.
 * - **One audit row per batch** (a pass of one tenant), counts only, no person and
 *   no resource id: the per-instance record is the tombstone. Written in its own
 *   transaction AFTER the purges committed, so a failing audit insert cannot undo
 *   an irreversible delete; the failure is logged and fails the run.
 *
 * Every tenant is walked, whatever its status (Issue #1939): the retention policy
 * has no tenant-status exception.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import {
  errorClassOf,
  fetchRetentionTenants,
  iterateTenantsInBatches,
  type TenantBatchFailure,
  type TenantRow
} from "../../../lib/jobs/batching";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";

/** Candidates one pass may propose for one tenant (the SQL function clamps at 1000). */
export const WORKFLOW_PURGE_BATCH_LIMIT = 50;

/** Passes per tenant per run; a tenant that still has candidates then is reported as a backlog. */
export const WORKFLOW_PURGE_MAX_PASSES = 20;

/** The audit module key the RESTRICTIVE policy of `sql/947` binds the job role to. */
export const WORKFLOW_PURGE_AUDIT_MODULE_KEY = "workflow";

/**
 * SQLSTATEs that mean "this instance cannot go right now; try again next run":
 * 55000 (the instance guard refused), 40001 (the purge rolled itself back),
 * 23503 (a foreign key refused), 40P01 (deadlock), 55P03 (lock not available)
 * and 57014 (statement cancelled by the time bound).
 */
export const WORKFLOW_PURGE_SKIP_SQLSTATES: readonly string[] = [
  "55000",
  "40001",
  "23503",
  "40P01",
  "55P03",
  "57014"
];

export type WorkflowPurgeCursor = {
  /** `timestamptz` as TEXT, so microseconds survive the round trip (a JS Date keeps milliseconds). */
  completedAt: string;
  instanceId: string;
};

export type WorkflowPurgeCandidate = WorkflowPurgeCursor;

export type WorkflowPurgeInstanceResult = {
  purged: boolean;
  decisionsDeleted: number;
  assignmentsDeleted: number;
  joinArrivalsDeleted: number;
  tasksDeleted: number;
};

/**
 * One page of candidates for one tenant, oldest completion first, strictly after
 * `after`. Read only. Takes the tenant's SHARED retention lock first (a separate
 * statement, so the read that follows takes a fresh snapshot after the lock was
 * granted), which is also what keeps this function from being a way around it.
 */
export async function listWorkflowPurgeCandidates(
  tx: Bun.SQL,
  tenantId: string,
  limit: number,
  after: WorkflowPurgeCursor | null
): Promise<WorkflowPurgeCandidate[]> {
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT instance_id, completed_at::text AS completed_at
    FROM awcms_workflow_purge_candidates(
      ${tenantId}::uuid,
      ${limit}::integer,
      ${after?.completedAt ?? null}::timestamptz,
      ${after?.instanceId ?? null}::uuid
    )
  `) as { instance_id: string; completed_at: string }[];

  return rows.map((row) => ({
    completedAt: row.completed_at,
    instanceId: row.instance_id
  }));
}

/**
 * Purges ONE instance. The caller supplies the tenant transaction; this takes
 * the tenant's SHARED retention lock FIRST, in that same transaction, so the hold
 * check the function makes and its DELETEs cannot straddle a hold that commits
 * in between (Issue #1938, Issue #2107).
 */
export async function purgeWorkflowInstance(
  tx: Bun.SQL,
  tenantId: string,
  instanceId: string
): Promise<WorkflowPurgeInstanceResult> {
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT purged, decisions_deleted, assignments_deleted,
           join_arrivals_deleted, tasks_deleted
    FROM awcms_workflow_purge_instance(${tenantId}::uuid, ${instanceId}::uuid)
  `) as {
    purged: boolean;
    decisions_deleted: number;
    assignments_deleted: number;
    join_arrivals_deleted: number;
    tasks_deleted: number;
  }[];
  const row = rows[0];

  return {
    purged: row?.purged === true,
    decisionsDeleted: Number(row?.decisions_deleted ?? 0),
    assignmentsDeleted: Number(row?.assignments_deleted ?? 0),
    joinArrivalsDeleted: Number(row?.join_arrivals_deleted ?? 0),
    tasksDeleted: Number(row?.tasks_deleted ?? 0)
  };
}

export type WorkflowPurgeBatchCounts = {
  instancesPurged: number;
  decisionsDeleted: number;
  assignmentsDeleted: number;
  joinArrivalsDeleted: number;
  tasksDeleted: number;
  /** Candidates the database declined or the pass had to leave for the next run. */
  instancesSkipped: number;
};

const EMPTY_COUNTS: WorkflowPurgeBatchCounts = {
  instancesPurged: 0,
  decisionsDeleted: 0,
  assignmentsDeleted: 0,
  joinArrivalsDeleted: 0,
  tasksDeleted: 0,
  instancesSkipped: 0
};

export function sqlStateOf(error: unknown): string | undefined {
  const code = (error as { errno?: unknown } | null)?.errno;

  return typeof code === "string" ? code : undefined;
}

export function isSkippableWorkflowPurgeError(error: unknown): boolean {
  const code = sqlStateOf(error);

  return code !== undefined && WORKFLOW_PURGE_SKIP_SQLSTATES.includes(code);
}

/**
 * The audit row of one batch. Counts and the pass number only: no person, no
 * resource id, no free text (the `sql/947` policy refuses any other attribute).
 */
async function recordWorkflowPurgeBatchAudit(
  sql: Bun.SQL,
  tenantId: string,
  counts: WorkflowPurgeBatchCounts,
  passNumber: number,
  correlationId: string | undefined
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: WORKFLOW_PURGE_AUDIT_MODULE_KEY,
        action: "purge",
        resourceType: "workflow_purge",
        severity: "info",
        message: "Workflow retention purge of a tenant batch.",
        attributes: { ...counts, passes: passNumber },
        correlationId
      });
    },
    { workClass: "maintenance" }
  );
}

export type WorkflowPurgePassResult = {
  /** Candidates this pass saw; the batching loop stops at 0. */
  count: number;
  counts: WorkflowPurgeBatchCounts;
  /** True when the page was not full: nothing is left after this pass. */
  drained: boolean;
};

export type WorkflowPurgeTenantState = {
  cursor: WorkflowPurgeCursor | null;
  drained: boolean;
  passes: number;
  /** Set when an audit insert failed; the purges before it are committed. */
  auditFailed: boolean;
};

/**
 * One bounded pass for one tenant: a page of candidates after `state.cursor`,
 * one transaction per instance, then one audit row for what the pass did. The
 * audit row is written even when an unexpected error ends the pass, so a purge
 * that committed is never unrecorded; the error is rethrown afterwards.
 */
export async function runWorkflowPurgePass(
  sql: Bun.SQL,
  tenantId: string,
  state: WorkflowPurgeTenantState,
  options: { limit?: number; correlationId?: string } = {}
): Promise<WorkflowPurgePassResult> {
  const limit = options.limit ?? WORKFLOW_PURGE_BATCH_LIMIT;
  const counts: WorkflowPurgeBatchCounts = { ...EMPTY_COUNTS };

  if (state.drained) {
    return { count: 0, counts, drained: true };
  }

  const candidates = await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => listWorkflowPurgeCandidates(tx, tenantId, limit, state.cursor),
    { workClass: "maintenance" }
  );

  state.passes += 1;

  let failure: unknown;
  let failed = false;

  try {
    for (const candidate of candidates) {
      // The cursor moves past every candidate seen, whatever happens to it.
      state.cursor = candidate;

      try {
        const result = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) => purgeWorkflowInstance(tx, tenantId, candidate.instanceId),
          { workClass: "maintenance" }
        );

        if (result.purged) {
          counts.instancesPurged += 1;
          counts.decisionsDeleted += result.decisionsDeleted;
          counts.assignmentsDeleted += result.assignmentsDeleted;
          counts.joinArrivalsDeleted += result.joinArrivalsDeleted;
          counts.tasksDeleted += result.tasksDeleted;
        } else {
          // Stopped being eligible between the page and the purge: a hold, a
          // reference or a floor arrived. Not an error.
          counts.instancesSkipped += 1;
        }
      } catch (error) {
        if (!isSkippableWorkflowPurgeError(error)) {
          throw error;
        }

        counts.instancesSkipped += 1;
        log("info", "workflow.purge.instance_skipped", {
          tenantId,
          sqlstate: sqlStateOf(error)
        });
      }
    }
  } catch (error) {
    failed = true;
    failure = error;
  }

  if (candidates.length < limit) {
    state.drained = true;
  }

  if (counts.instancesPurged > 0 || counts.instancesSkipped > 0) {
    try {
      await recordWorkflowPurgeBatchAudit(
        sql,
        tenantId,
        counts,
        state.passes,
        options.correlationId
      );
    } catch (error) {
      // tx-swallow-ok: `sql` here is the pooled job client, not a transaction:
      // the audit insert ran in its own withTenantOrThrow transaction, which has
      // already rolled back; the purges it describes committed in earlier
      // transactions and are not undone by this failure.
      state.auditFailed = true;
      log("error", "workflow.purge.audit_failed", {
        tenantId,
        errorClass: errorClassOf(error),
        sqlstate: sqlStateOf(error)
      });
    }
  }

  if (failed) {
    throw failure;
  }

  return { count: candidates.length, counts, drained: state.drained };
}

export type WorkflowPurgeOptions = {
  /** Test seam: candidates per pass. */
  batchLimit?: number;
  /** Test seam: passes per tenant per run. */
  maxPasses?: number;
  /** Restrict the run to one tenant (the first commit run of an environment, ADR-0185 owner decision 7). */
  onlyTenantId?: string;
};

export type WorkflowPurgeTenantTotals = WorkflowPurgeBatchCounts & {
  passes: number;
};

export type WorkflowPurgeRunResult = {
  tenantsChecked: number;
  totals: WorkflowPurgeBatchCounts;
  /** Tenants that still had candidates after the pass cap; the next run continues them. */
  tenantsWithBacklog: string[];
  /** Tenants whose pass threw (error class only, never a message). */
  failed: TenantBatchFailure[];
  /** Tenants whose audit row could not be written. */
  auditFailures: string[];
  aborted: boolean;
};

export type WorkflowPurgeDryRunResult = {
  tenantsChecked: number;
  /** Instances the database says are eligible now (a lower bound when `cappedTenants` is non-empty). */
  eligible: number;
  /** Tenants whose count stopped at the scan bound (`passes x limit`). */
  cappedTenants: string[];
  /** The oldest completion instant seen across tenants, as text, or null. */
  oldestCompletedAt: string | null;
  failed: TenantBatchFailure[];
  aborted: boolean;
};

async function walkedTenants(
  sql: Bun.SQL,
  onlyTenantId: string | undefined
): Promise<TenantRow[]> {
  const tenants = await fetchRetentionTenants(sql);

  return onlyTenantId === undefined
    ? tenants
    : tenants.filter((tenant) => tenant.id === onlyTenantId);
}

/**
 * The real run: every tenant (or the one named), bounded passes with a cursor,
 * one tenant's failure never stops the others.
 */
export async function runWorkflowPurge(
  sql: Bun.SQL,
  ctx: { correlationId?: string; signal?: AbortSignal },
  options: WorkflowPurgeOptions = {}
): Promise<WorkflowPurgeRunResult> {
  const tenants = await walkedTenants(sql, options.onlyTenantId);
  const states = new Map<string, WorkflowPurgeTenantState>();
  const totals: WorkflowPurgeBatchCounts = { ...EMPTY_COUNTS };

  const stateOf = (tenantId: string): WorkflowPurgeTenantState => {
    let state = states.get(tenantId);

    if (state === undefined) {
      state = { cursor: null, drained: false, passes: 0, auditFailed: false };
      states.set(tenantId, state);
    }

    return state;
  };

  const outcome = await iterateTenantsInBatches(
    sql,
    async (tenantId) => {
      const state = stateOf(tenantId);

      try {
        const pass = await runWorkflowPurgePass(sql, tenantId, state, {
          limit: options.batchLimit,
          correlationId: ctx.correlationId
        });

        for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
          totals[key] += pass.counts[key];
        }

        return pass;
      } catch (error) {
        log("error", "workflow.purge.tenant_pass_failed", {
          tenantId,
          errorClass: errorClassOf(error),
          sqlstate: sqlStateOf(error)
        });

        throw error;
      }
    },
    {
      tenants,
      signal: ctx.signal,
      maxPasses: options.maxPasses ?? WORKFLOW_PURGE_MAX_PASSES
    }
  );

  const tenantsWithBacklog: string[] = [];
  const auditFailures: string[] = [];

  for (const [tenantId, tenantOutcome] of outcome.perTenant) {
    if (tenantOutcome.hitPassLimit && !stateOf(tenantId).drained) {
      tenantsWithBacklog.push(tenantId);
    }
  }
  for (const [tenantId, state] of states) {
    if (state.auditFailed) auditFailures.push(tenantId);
  }

  return {
    tenantsChecked: tenants.length,
    totals,
    tenantsWithBacklog,
    failed: outcome.failedTenants,
    auditFailures,
    aborted: outcome.aborted
  };
}

/**
 * The dry run: counts what a real run would reach, per tenant, by paging the same
 * candidate function with the same cursor, and deletes nothing (it never calls
 * `awcms_workflow_purge_instance`). Bounded by `passes x limit` per tenant.
 */
export async function runWorkflowPurgeDryRun(
  sql: Bun.SQL,
  ctx: { signal?: AbortSignal },
  options: WorkflowPurgeOptions = {}
): Promise<WorkflowPurgeDryRunResult> {
  const tenants = await walkedTenants(sql, options.onlyTenantId);
  const limit = options.batchLimit ?? WORKFLOW_PURGE_BATCH_LIMIT;
  const maxPasses = options.maxPasses ?? WORKFLOW_PURGE_MAX_PASSES;
  const result: WorkflowPurgeDryRunResult = {
    tenantsChecked: tenants.length,
    eligible: 0,
    cappedTenants: [],
    oldestCompletedAt: null,
    failed: [],
    aborted: false
  };

  for (const tenant of tenants) {
    if (ctx.signal?.aborted) {
      result.aborted = true;
      break;
    }

    let cursor: WorkflowPurgeCursor | null = null;

    try {
      for (let pass = 0; pass < maxPasses; pass += 1) {
        const page: WorkflowPurgeCandidate[] = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) => listWorkflowPurgeCandidates(tx, tenant.id, limit, cursor),
          { workClass: "maintenance" }
        );

        result.eligible += page.length;

        if (page.length > 0) {
          const first = page[0]!.completedAt;

          // Same session time zone and format, so text order is time order.
          if (
            result.oldestCompletedAt === null ||
            first < result.oldestCompletedAt
          ) {
            result.oldestCompletedAt = first;
          }

          cursor = page[page.length - 1]!;
        }

        if (page.length < limit) break;

        if (pass === maxPasses - 1) {
          result.cappedTenants.push(tenant.id);
        }
      }
    } catch (error) {
      // tx-swallow-ok: each page ran in its own withTenantOrThrow transaction,
      // which has already rolled back, so the next tenant starts clean.
      result.failed.push({
        tenantId: tenant.id,
        errorClass: errorClassOf(error)
      });
      log("error", "workflow.purge.dry_run_failed", {
        tenantId: tenant.id,
        errorClass: errorClassOf(error),
        sqlstate: sqlStateOf(error)
      });
    }
  }

  return result;
}
