/**
 * Scheduled run of the autonomous lead retention sweep — Issue #1682, ADR-0189.
 *
 * Shape: the same as the profile sweep (#1843) and the proposer (#1834): bounded
 * per-tenant passes under `withTenantOrThrow` (the functions refuse any tenant
 * but the transaction's own), a failure in one tenant never stops the others, a
 * run that could not drain its backlog reports `partial` instead of a green
 * line. It WRITES (through `awcms_crm_lead_retention_sweep`, by the owner's
 * decision, no checker), so each pass that changed something writes one audit
 * row with COUNTS only: no lead id, name, contact point or note is ever recorded.
 *
 * It runs for EVERY active tenant, with the `crm_leads` tenant switch on or off:
 * erasure that is owed must not depend on a feature flag that can be turned off.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  iterateTenantsInBatches,
  type BatchPassResult,
  type TenantBatchFailure,
  type TenantRow
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import {
  countDueLeadRetention,
  isLeadRetentionHeld,
  sweepLeadRetention
} from "./lead-retention";

const CRM_LEADS_MODULE_KEY = "crm_leads";

/** Bounded per pass (per kind); the loop re-runs until a pass changes nothing or hits the pass ceiling. */
const RETENTION_BATCH_LIMIT = 100;

/** A dry run counts at most this many leads per kind per tenant, and says so when it hits it. */
const DRY_RUN_LIMIT = 1000;

/**
 * EVERY tenant, whatever its status: an erasure that is owed does not depend on
 * the tenant being `active` (a suspended tenant still holds its prospects'
 * personal data). `awcms_tenants` has no RLS, so a plain read is safe.
 */
async function fetchRetentionTenants(sql: Bun.SQL): Promise<TenantRow[]> {
  return (await sql`SELECT id FROM awcms_tenants ORDER BY id`) as TenantRow[];
}

export type LeadRetentionResult = {
  tenantsChecked: number;
  leadsAnonymized: number;
  convertedTextsErased: number;
  /** Of `leadsAnonymized`, the merged-away leads. */
  mergedAnonymized: number;
  /** Dry run only: tenants a legal hold is pausing, so a count of 0 is not read as "nothing due". */
  tenantsHeld: string[];
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
  /** Dry run only: tenants whose count hit the cap, so the figure is a lower bound. */
  tenantsCountCapped: string[];
};

async function retentionPass(
  sql: Bun.SQL,
  tenantId: string,
  totals: { anonymized: number; texts: number; merged: number },
  batchLimit: number
): Promise<BatchPassResult> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const done = await sweepLeadRetention(tx, tenantId, batchLimit);

      if (done.leadsAnonymized + done.convertedTextsErased > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: CRM_LEADS_MODULE_KEY,
          action: "crm_leads.lead.retention_swept",
          resourceType: "lead",
          severity: "warning",
          message: `${done.leadsAnonymized} lead(s) past their retention window (${done.mergedAnonymized} of them merged away) were anonymised and the free text of ${done.convertedTextsErased} converted lead(s) was erased.`,
          attributes: {
            leadsAnonymized: done.leadsAnonymized,
            convertedTextsErased: done.convertedTextsErased,
            mergedAnonymized: done.mergedAnonymized
          }
        });
      }

      return {
        count: done.leadsAnonymized + done.convertedTextsErased,
        ...done
      };
    },
    { workClass: "maintenance" }
  ).then((result) => {
    // Totals are summed only after the tenant transaction COMMITTED.
    totals.anonymized += result.leadsAnonymized;
    totals.texts += result.convertedTextsErased;
    totals.merged += result.mergedAnonymized;

    return { count: result.count };
  });
}

export type LeadRetentionOptions = {
  /** Leads per kind per pass (default 100). Exposed so a test can drive a backlog past the pass bound cheaply. */
  batchLimit?: number;
  /** Passes per tenant before the run reports `partial` (default: the shared batching bound). */
  maxPasses?: number;
};

export async function runLeadRetention(
  sql: Bun.SQL,
  ctx: JobContext,
  options: LeadRetentionOptions = {}
): Promise<LeadRetentionResult> {
  if (ctx.dryRun) {
    const tenants = await fetchRetentionTenants(sql);
    let leadsAnonymized = 0;
    let convertedTextsErased = 0;
    let mergedAnonymized = 0;
    const tenantsHeld: string[] = [];
    let aborted = false;
    const tenantsCountCapped: string[] = [];

    for (const tenant of tenants) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const { due, held } = await withTenantOrThrow(
        sql,
        tenant.id,
        async (tx) => ({
          due: await countDueLeadRetention(tx, tenant.id, DRY_RUN_LIMIT),
          held: await isLeadRetentionHeld(tx, tenant.id)
        }),
        { workClass: "maintenance" }
      );

      if (held) tenantsHeld.push(tenant.id);

      leadsAnonymized += due.leadsAnonymized;
      convertedTextsErased += due.convertedTextsErased;
      mergedAnonymized += due.mergedAnonymized;

      if (
        due.leadsAnonymized >= DRY_RUN_LIMIT ||
        due.convertedTextsErased >= DRY_RUN_LIMIT
      ) {
        tenantsCountCapped.push(tenant.id);
      }
    }

    return {
      tenantsChecked: tenants.length,
      leadsAnonymized,
      convertedTextsErased,
      mergedAnonymized,
      tenantsHeld,
      tenantsHitPassLimit: [],
      failedTenants: [],
      aborted,
      tenantsCountCapped
    };
  }

  const totals = { anonymized: 0, texts: 0, merged: 0 };
  const outcome = await iterateTenantsInBatches(
    sql,
    (tenantId) =>
      retentionPass(
        sql,
        tenantId,
        totals,
        options.batchLimit ?? RETENTION_BATCH_LIMIT
      ),
    {
      signal: ctx.signal,
      maxPasses: options.maxPasses,
      tenants: await fetchRetentionTenants(sql)
    }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    leadsAnonymized: totals.anonymized,
    convertedTextsErased: totals.texts,
    mergedAnonymized: totals.merged,
    tenantsHeld: [],
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted,
    tenantsCountCapped: []
  };
}
