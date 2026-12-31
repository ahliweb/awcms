/**
 * The workflow delegation retention purge, caller side — Issue #1818, ADR-0185
 * slice S4 (section 8).
 *
 * A delegation is removed when its own clock allows it: COALESCE(revoked_at,
 * effective_to) is older than 1,825 days, no surviving decision cites it as the
 * authority behind an `on_behalf_of`, and no legal hold (tenant-wide or on
 * `workflow.workflow_delegations`, with the 30-day grace after a release) covers
 * it. `awcms_workflow_purge_delegation` (`sql/956`) decides all of that inside the
 * database, on the database clock; a candidate id handed to it is a HINT, and
 * anything ineligible answers `false`. Nothing here decides eligibility and
 * nothing deletes by another route: the job role holds no table privilege.
 *
 * It runs AFTER the instance purge of the same tenant in the same job run: a
 * delegation is held while a decision that cites it survives, and those decisions
 * go with their instance. A delegation freed by this run's instance purge is
 * therefore reached in the same run.
 *
 * The same discipline as the instance purge applies (see
 * `workflow-retention-purge.ts`): the tenant's SHARED retention lock first, in
 * the same transaction as the call; one transaction per delegation; a keyset
 * cursor that moves past every candidate seen; skippable SQLSTATEs mean "leave it
 * for the next run"; one audit row per tenant pass, counts only, written in its
 * own transaction after the deletes committed.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import {
  errorClassOf,
  fetchRetentionTenants,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  WORKFLOW_PURGE_AUDIT_MODULE_KEY,
  WORKFLOW_PURGE_BATCH_LIMIT,
  WORKFLOW_PURGE_MAX_PASSES,
  isSkippableWorkflowPurgeError,
  sqlStateOf,
  type WorkflowPurgeOptions
} from "./workflow-retention-purge";

export type WorkflowDelegationCursor = {
  /** `timestamptz` as TEXT, so microseconds survive the round trip. */
  endedAt: string;
  delegationId: string;
};

export type WorkflowDelegationCounts = {
  delegationsPurged: number;
  /** Candidates the database declined or the pass had to leave for the next run. */
  delegationsSkipped: number;
};

export async function listWorkflowDelegationPurgeCandidates(
  tx: Bun.SQL,
  tenantId: string,
  limit: number,
  after: WorkflowDelegationCursor | null
): Promise<WorkflowDelegationCursor[]> {
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT delegation_id, ended_at::text AS ended_at
    FROM awcms_workflow_delegation_purge_candidates(
      ${tenantId}::uuid,
      ${limit}::integer,
      ${after?.endedAt ?? null}::timestamptz,
      ${after?.delegationId ?? null}::uuid
    )
  `) as { delegation_id: string; ended_at: string }[];

  return rows.map((row) => ({
    endedAt: row.ended_at,
    delegationId: row.delegation_id
  }));
}

/** Purges ONE delegation: the shared retention lock first, then the definer function. */
export async function purgeWorkflowDelegation(
  tx: Bun.SQL,
  tenantId: string,
  delegationId: string
): Promise<boolean> {
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT awcms_workflow_purge_delegation(${tenantId}::uuid, ${delegationId}::uuid) AS purged
  `) as { purged: boolean }[];

  return rows[0]?.purged === true;
}

async function recordDelegationPurgeAudit(
  sql: Bun.SQL,
  tenantId: string,
  counts: WorkflowDelegationCounts,
  passes: number,
  correlationId: string | undefined
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: WORKFLOW_PURGE_AUDIT_MODULE_KEY,
        action: "purge_delegations",
        resourceType: "workflow_delegation_purge",
        severity: "info",
        message: "Workflow retention purge of delegations of a tenant batch.",
        attributes: { ...counts, passes },
        correlationId
      });
    },
    { workClass: "maintenance" }
  );
}

export type WorkflowDelegationPurgeRunResult = {
  tenantsChecked: number;
  totals: WorkflowDelegationCounts;
  tenantsWithBacklog: string[];
  failed: TenantBatchFailure[];
  auditFailures: string[];
  aborted: boolean;
};

export type WorkflowDelegationDryRunResult = {
  tenantsChecked: number;
  eligible: number;
  cappedTenants: string[];
  failed: TenantBatchFailure[];
  aborted: boolean;
};

async function walkedTenants(sql: Bun.SQL, onlyTenantId: string | undefined) {
  const tenants = await fetchRetentionTenants(sql);

  return onlyTenantId === undefined
    ? tenants
    : tenants.filter((tenant) => tenant.id === onlyTenantId);
}

/**
 * The real run for delegations: every tenant (or the one named), bounded passes
 * with a cursor; one tenant's failure never stops the others.
 */
export async function runWorkflowDelegationPurge(
  sql: Bun.SQL,
  ctx: { correlationId?: string; signal?: AbortSignal },
  options: WorkflowPurgeOptions = {}
): Promise<WorkflowDelegationPurgeRunResult> {
  const tenants = await walkedTenants(sql, options.onlyTenantId);
  const limit = options.batchLimit ?? WORKFLOW_PURGE_BATCH_LIMIT;
  const maxPasses = options.maxPasses ?? WORKFLOW_PURGE_MAX_PASSES;
  const result: WorkflowDelegationPurgeRunResult = {
    tenantsChecked: tenants.length,
    totals: { delegationsPurged: 0, delegationsSkipped: 0 },
    tenantsWithBacklog: [],
    failed: [],
    auditFailures: [],
    aborted: false
  };

  for (const tenant of tenants) {
    if (ctx.signal?.aborted) {
      result.aborted = true;
      break;
    }

    const tenantId = tenant.id;
    const counts: WorkflowDelegationCounts = {
      delegationsPurged: 0,
      delegationsSkipped: 0
    };
    let cursor: WorkflowDelegationCursor | null = null;
    let drained = false;
    let passes = 0;
    let failure: unknown;
    let failed = false;

    try {
      for (; passes < maxPasses;) {
        const page: WorkflowDelegationCursor[] = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) =>
            listWorkflowDelegationPurgeCandidates(tx, tenantId, limit, cursor),
          { workClass: "maintenance" }
        );

        passes += 1;

        for (const candidate of page) {
          // The cursor moves past every candidate seen, whatever happens to it.
          cursor = candidate;

          try {
            const purged = await withTenantOrThrow(
              sql,
              tenantId,
              (tx) =>
                purgeWorkflowDelegation(tx, tenantId, candidate.delegationId),
              { workClass: "maintenance" }
            );

            if (purged) counts.delegationsPurged += 1;
            else counts.delegationsSkipped += 1;
          } catch (error) {
            if (!isSkippableWorkflowPurgeError(error)) throw error;

            counts.delegationsSkipped += 1;
            log("info", "workflow.purge.delegation_skipped", {
              tenantId,
              sqlstate: sqlStateOf(error)
            });
          }
        }

        if (page.length < limit) {
          drained = true;
          break;
        }
      }
    } catch (error) {
      failed = true;
      failure = error;
    }

    if (counts.delegationsPurged > 0 || counts.delegationsSkipped > 0) {
      try {
        await recordDelegationPurgeAudit(
          sql,
          tenantId,
          counts,
          Math.max(passes, 1),
          ctx.correlationId
        );
      } catch (error) {
        // tx-swallow-ok: `sql` here is the pooled job client, not a transaction:
        // the audit insert ran in its own withTenantOrThrow transaction, which
        // has already rolled back; the purges it describes committed in earlier
        // transactions and are not undone by this failure.
        result.auditFailures.push(tenantId);
        log("error", "workflow.purge.delegation_audit_failed", {
          tenantId,
          errorClass: errorClassOf(error),
          sqlstate: sqlStateOf(error)
        });
      }
    }

    result.totals.delegationsPurged += counts.delegationsPurged;
    result.totals.delegationsSkipped += counts.delegationsSkipped;

    if (failed) {
      // tx-swallow-ok: every database call above ran in its own transaction,
      // already rolled back; the next tenant starts clean.
      result.failed.push({ tenantId, errorClass: errorClassOf(failure) });
      log("error", "workflow.purge.delegation_tenant_pass_failed", {
        tenantId,
        errorClass: errorClassOf(failure),
        sqlstate: sqlStateOf(failure)
      });
    } else if (!drained) {
      result.tenantsWithBacklog.push(tenantId);
    }
  }

  return result;
}

/**
 * The dry run: counts the delegations a real run would reach by paging the same
 * candidate function with the same cursor; it never calls
 * `awcms_workflow_purge_delegation`. Bounded by `passes x limit` per tenant. An
 * instance purge that a real run performs first can free more delegations than
 * the dry run shows (they are held while a citing decision survives): the count
 * is what is eligible NOW.
 */
export async function runWorkflowDelegationDryRun(
  sql: Bun.SQL,
  ctx: { signal?: AbortSignal },
  options: WorkflowPurgeOptions = {}
): Promise<WorkflowDelegationDryRunResult> {
  const tenants = await walkedTenants(sql, options.onlyTenantId);
  const limit = options.batchLimit ?? WORKFLOW_PURGE_BATCH_LIMIT;
  const maxPasses = options.maxPasses ?? WORKFLOW_PURGE_MAX_PASSES;
  const result: WorkflowDelegationDryRunResult = {
    tenantsChecked: tenants.length,
    eligible: 0,
    cappedTenants: [],
    failed: [],
    aborted: false
  };

  for (const tenant of tenants) {
    if (ctx.signal?.aborted) {
      result.aborted = true;
      break;
    }

    let cursor: WorkflowDelegationCursor | null = null;

    try {
      for (let pass = 0; pass < maxPasses; pass += 1) {
        const page: WorkflowDelegationCursor[] = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            listWorkflowDelegationPurgeCandidates(tx, tenant.id, limit, cursor),
          { workClass: "maintenance" }
        );

        result.eligible += page.length;

        if (page.length > 0) cursor = page[page.length - 1]!;
        if (page.length < limit) break;
        if (pass === maxPasses - 1) result.cappedTenants.push(tenant.id);
      }
    } catch (error) {
      // tx-swallow-ok: each page ran in its own withTenantOrThrow transaction,
      // which has already rolled back, so the next tenant starts clean.
      result.failed.push({
        tenantId: tenant.id,
        errorClass: errorClassOf(error)
      });
      log("error", "workflow.purge.delegation_dry_run_failed", {
        tenantId: tenant.id,
        errorClass: errorClassOf(error),
        sqlstate: sqlStateOf(error)
      });
    }
  }

  return result;
}
