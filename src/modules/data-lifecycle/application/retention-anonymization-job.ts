/**
 * Scheduled proposer of the 90-day anonymisation sweep — Issue #1834, epic #1397.
 *
 * ## It opens requests; it never erases
 *
 * Each pass asks `awcms_propose_retention_anonymizations` (sql/881) to open a
 * `pending_approval` erasure request for the accounts that are due, and writes
 * one audit row per tenant per pass saying how many. A human checker decides
 * each request through the ordinary decide endpoint (ADR-0094 Decision 3); this
 * job holds no privilege that could anonymise anybody, and its function can only
 * INSERT a pending request. See `retention-anonymization.ts` for why, and for
 * what the approval re-checks.
 *
 * ## Shape
 *
 * The same as `delegated-access-expiry-job.ts`: bounded per-tenant passes under
 * `withTenantOrThrow` (the function refuses any tenant but the transaction's
 * own), a failure in one tenant never stops the others, a run that could not
 * drain its backlog reports `partial` instead of a green line.
 *
 * The audit row carries a COUNT only. The per-account evidence is the request
 * row itself (subject, clock date in its reason, `origin = 'retention_sweep'`),
 * and no name, address or identifier is ever written by this job.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  iterateTenantsInBatches,
  fetchRetentionTenants,
  type BatchPassResult,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import {
  listPendingRetentionProposals,
  proposeRetentionAnonymizations
} from "./retention-anonymization";

const DATA_LIFECYCLE_MODULE_KEY = "data_lifecycle";

/** Bounded per pass; the loop re-runs until a pass opens nothing or hits the pass ceiling. */
const PROPOSAL_BATCH_LIMIT = 100;

/** A dry run lists at most this many accounts per tenant, and says so when it hits it. */
const DRY_RUN_LIMIT = 1000;

export type RetentionAnonymizationProposalResult = {
  tenantsChecked: number;
  proposalsOpened: number;
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
  /** Dry run only: tenants whose due list hit the cap, so the count is a lower bound. */
  tenantsCountCapped: string[];
};

async function proposalPass(
  sql: Bun.SQL,
  tenantId: string
): Promise<BatchPassResult> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const opened = await proposeRetentionAnonymizations(
        tx,
        tenantId,
        PROPOSAL_BATCH_LIMIT
      );

      if (opened > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: DATA_LIFECYCLE_MODULE_KEY,
          action: "retention_anonymization.proposed",
          resourceType: "subject_request",
          severity: "warning",
          message: `${opened} account(s) inactive for more than 90 days were proposed for anonymisation; each awaits a checker's decision.`,
          attributes: { proposedCount: opened }
        });
      }

      return { count: opened };
    },
    { workClass: "maintenance" }
  );
}

/** Read-only count for `--dry-run`, per tenant and inside `withTenant` (the tables are FORCE RLS). */
async function countDueForTenant(
  sql: Bun.SQL,
  tenantId: string
): Promise<{ count: number; capped: boolean }> {
  const due = await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => listPendingRetentionProposals(tx, tenantId, DRY_RUN_LIMIT),
    { workClass: "maintenance" }
  );

  return { count: due.length, capped: due.length >= DRY_RUN_LIMIT };
}

export async function runRetentionAnonymizationProposals(
  sql: Bun.SQL,
  ctx: JobContext
): Promise<RetentionAnonymizationProposalResult> {
  if (ctx.dryRun) {
    const tenants = await fetchRetentionTenants(sql);
    let proposalsOpened = 0;
    let aborted = false;
    const tenantsCountCapped: string[] = [];

    for (const tenant of tenants) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const due = await countDueForTenant(sql, tenant.id);

      proposalsOpened += due.count;

      if (due.capped) tenantsCountCapped.push(tenant.id);
    }

    return {
      tenantsChecked: tenants.length,
      proposalsOpened,
      tenantsHitPassLimit: [],
      failedTenants: [],
      aborted,
      tenantsCountCapped
    };
  }

  const outcome = await iterateTenantsInBatches(
    sql,
    (tenantId) => proposalPass(sql, tenantId),
    { signal: ctx.signal, tenants: await fetchRetentionTenants(sql) }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    proposalsOpened: outcome.totalCount,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted,
    tenantsCountCapped: []
  };
}
