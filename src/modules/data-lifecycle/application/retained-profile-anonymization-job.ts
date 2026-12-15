/**
 * Scheduled run of the autonomous 90-day anonymisation of profiles and
 * identifiers that no account owns — Issue #1843, epic #1397.
 *
 * Shape: the same as `retention-anonymization-job.ts` (#1834): bounded
 * per-tenant passes under `withTenantOrThrow` (the functions refuse any tenant
 * but the transaction's own), a failure in one tenant never stops the others, a
 * run that could not drain its backlog reports `partial` instead of a green
 * line. Unlike that job it WRITES (through `awcms_anonymize_retained_profiles`,
 * the owner's decision of 7 December 2026), so the audit row records the counts
 * of what was overwritten. It never records a name, address or identifier.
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
  anonymizeRetainedProfiles,
  countDueRetainedProfiles
} from "./retained-profile-anonymization";

const DATA_LIFECYCLE_MODULE_KEY = "data_lifecycle";

/** Bounded per pass (per kind); the loop re-runs until a pass changes nothing or hits the pass ceiling. */
const ANONYMIZATION_BATCH_LIMIT = 100;

/** A dry run counts at most this many rows per kind per tenant, and says so when it hits it. */
const DRY_RUN_LIMIT = 1000;

export type RetainedProfileAnonymizationResult = {
  tenantsChecked: number;
  profilesAnonymized: number;
  identifiersAnonymized: number;
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
  /** Dry run only: tenants whose count hit the cap, so the figure is a lower bound. */
  tenantsCountCapped: string[];
};

async function anonymizationPass(
  sql: Bun.SQL,
  tenantId: string,
  totals: { profiles: number; identifiers: number },
  batchLimit: number
): Promise<BatchPassResult> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const done = await anonymizeRetainedProfiles(tx, tenantId, batchLimit);

      if (done.profiles + done.identifiers > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: DATA_LIFECYCLE_MODULE_KEY,
          action: "retained_profile.anonymized",
          resourceType: "profile",
          severity: "warning",
          message: `${done.profiles} profile(s) and ${done.identifiers} identifier(s) soft-deleted for more than 90 days were anonymised.`,
          attributes: {
            profilesAnonymized: done.profiles,
            identifiersAnonymized: done.identifiers
          }
        });
      }

      return { count: done.profiles + done.identifiers, ...done };
    },
    { workClass: "maintenance" }
  ).then((result) => {
    // Totals are summed only after the tenant transaction COMMITTED.
    totals.profiles += result.profiles;
    totals.identifiers += result.identifiers;

    return { count: result.count };
  });
}

export type RetainedProfileAnonymizationOptions = {
  /** Rows per kind per pass (default 100). Exposed so a test can drive a backlog past the pass bound cheaply. */
  batchLimit?: number;
  /** Passes per tenant before the run reports `partial` (default: the shared batching bound). */
  maxPasses?: number;
};

export async function runRetainedProfileAnonymization(
  sql: Bun.SQL,
  ctx: JobContext,
  options: RetainedProfileAnonymizationOptions = {}
): Promise<RetainedProfileAnonymizationResult> {
  if (ctx.dryRun) {
    const tenants = await fetchRetentionTenants(sql);
    let profilesAnonymized = 0;
    let identifiersAnonymized = 0;
    let aborted = false;
    const tenantsCountCapped: string[] = [];

    for (const tenant of tenants) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const due = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => countDueRetainedProfiles(tx, tenant.id, DRY_RUN_LIMIT),
        { workClass: "maintenance" }
      );

      profilesAnonymized += due.profiles;
      identifiersAnonymized += due.identifiers;

      if (due.profiles >= DRY_RUN_LIMIT || due.identifiers >= DRY_RUN_LIMIT) {
        tenantsCountCapped.push(tenant.id);
      }
    }

    return {
      tenantsChecked: tenants.length,
      profilesAnonymized,
      identifiersAnonymized,
      tenantsHitPassLimit: [],
      failedTenants: [],
      aborted,
      tenantsCountCapped
    };
  }

  const totals = { profiles: 0, identifiers: 0 };
  const outcome = await iterateTenantsInBatches(
    sql,
    (tenantId) =>
      anonymizationPass(
        sql,
        tenantId,
        totals,
        options.batchLimit ?? ANONYMIZATION_BATCH_LIMIT
      ),
    {
      signal: ctx.signal,
      maxPasses: options.maxPasses,
      tenants: await fetchRetentionTenants(sql)
    }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    profilesAnonymized: totals.profiles,
    identifiersAnonymized: totals.identifiers,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, value]) => value.hitPassLimit)
      .map(([tenantId]) => tenantId),
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted,
    tenantsCountCapped: []
  };
}
