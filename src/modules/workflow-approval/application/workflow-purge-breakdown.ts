/**
 * The workflow purge dry-run breakdown, caller side — Issue #1818, ADR-0185
 * section 10 (slice S5, the part that is not the owner's decision).
 *
 * `awcms_workflow_purge_dry_run_breakdown` (`sql/957`, replaced by
 * `sql/1480`) answers, for the transaction tenant, WHY finished instances and
 * delegations older than 1,825 days are still there: counts only, no id and no content. This file calls it
 * once per tenant, adds the tenants up and formats the report the owner reads
 * before enabling the job. It never decides eligibility and never deletes.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import {
  errorClassOf,
  fetchRetentionTenants,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import { log } from "../../../lib/logging/logger";
import {
  WORKFLOW_PURGE_BATCH_LIMIT,
  WORKFLOW_PURGE_MAX_PASSES,
  sqlStateOf,
  type WorkflowPurgeOptions
} from "./workflow-retention-purge";

/**
 * The scan bound: the same passes x batch limit the dry run's candidate scan has,
 * so the breakdown costs what the dry run costs and holds the shared retention
 * lock no longer than a purge page does. A tenant with more rows gets a lower bound.
 */
export const WORKFLOW_PURGE_BREAKDOWN_ROW_CAP =
  WORKFLOW_PURGE_BATCH_LIMIT * WORKFLOW_PURGE_MAX_PASSES;

export type WorkflowPurgeBreakdown = {
  instancesFinishedPastPeriod: number;
  instancesHeldByFloor: number;
  instancesHeldByReferrer: number;
  /** Referenced, but by none of the four known kinds below (a referrer added later). */
  instancesHeldByOtherReferrer: number;
  referrerHrAttendanceCorrection: number;
  referrerProcurementDocument: number;
  referrerOmesOperationRequest: number;
  referrerOmesAiEgressApproval: number;
  instancesHeldByLegalHold: number;
  instancesNotTombstonable: number;
  instancesEligible: number;
  delegationsEndedPastPeriod: number;
  delegationsCitedByDecision: number;
  delegationsHeldByLegalHold: number;
  delegationsEligible: number;
};

export const EMPTY_WORKFLOW_PURGE_BREAKDOWN: WorkflowPurgeBreakdown = {
  instancesFinishedPastPeriod: 0,
  instancesHeldByFloor: 0,
  instancesHeldByReferrer: 0,
  instancesHeldByOtherReferrer: 0,
  referrerHrAttendanceCorrection: 0,
  referrerProcurementDocument: 0,
  referrerOmesOperationRequest: 0,
  referrerOmesAiEgressApproval: 0,
  instancesHeldByLegalHold: 0,
  instancesNotTombstonable: 0,
  instancesEligible: 0,
  delegationsEndedPastPeriod: 0,
  delegationsCitedByDecision: 0,
  delegationsHeldByLegalHold: 0,
  delegationsEligible: 0
};

type BreakdownRow = Record<string, string | number | bigint | boolean | null>;

const COLUMN_BY_FIELD: Readonly<Record<keyof WorkflowPurgeBreakdown, string>> =
  {
    instancesFinishedPastPeriod: "instances_finished_past_period",
    instancesHeldByFloor: "instances_held_by_floor",
    instancesHeldByReferrer: "instances_held_by_referrer",
    instancesHeldByOtherReferrer: "instances_held_by_other_referrer",
    referrerHrAttendanceCorrection: "referrer_hr_attendance_correction",
    referrerProcurementDocument: "referrer_procurement_document",
    referrerOmesOperationRequest: "referrer_omes_operation_request",
    referrerOmesAiEgressApproval: "referrer_omes_ai_egress_approval",
    instancesHeldByLegalHold: "instances_held_by_legal_hold",
    instancesNotTombstonable: "instances_not_tombstonable",
    instancesEligible: "instances_eligible",
    delegationsEndedPastPeriod: "delegations_ended_past_period",
    delegationsCitedByDecision: "delegations_cited_by_decision",
    delegationsHeldByLegalHold: "delegations_held_by_legal_hold",
    delegationsEligible: "delegations_eligible"
  };

/** Maps the one row of the definer function to the typed counts (bigint arrives as text). */
export function parseWorkflowPurgeBreakdownRow(
  row: BreakdownRow | undefined
): WorkflowPurgeBreakdown {
  if (row === undefined) return { ...EMPTY_WORKFLOW_PURGE_BREAKDOWN };

  const out = { ...EMPTY_WORKFLOW_PURGE_BREAKDOWN };

  for (const field of Object.keys(COLUMN_BY_FIELD) as Array<
    keyof WorkflowPurgeBreakdown
  >) {
    const value = Number(row[COLUMN_BY_FIELD[field]] ?? 0);

    out[field] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  return out;
}

/** The scan flag of one row (`scan_capped`): more rows existed than the cap read. */
export function parseWorkflowPurgeBreakdownCapped(
  row: BreakdownRow | undefined
): boolean {
  return row?.scan_capped === true || row?.scan_capped === "t";
}

export function addWorkflowPurgeBreakdowns(
  a: WorkflowPurgeBreakdown,
  b: WorkflowPurgeBreakdown
): WorkflowPurgeBreakdown {
  const out = { ...a };

  for (const field of Object.keys(out) as Array<keyof WorkflowPurgeBreakdown>) {
    out[field] = a[field] + b[field];
  }

  return out;
}

/** One tenant's breakdown: the shared retention lock first, then the definer function. */
export async function readWorkflowPurgeBreakdown(
  tx: Bun.SQL,
  tenantId: string,
  rowCap: number = WORKFLOW_PURGE_BREAKDOWN_ROW_CAP
): Promise<WorkflowPurgeBreakdown & { capped: boolean }> {
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT * FROM awcms_workflow_purge_dry_run_breakdown(
      ${tenantId}::uuid, ${rowCap}::integer
    )
  `) as BreakdownRow[];

  return {
    ...parseWorkflowPurgeBreakdownRow(rows[0]),
    capped: parseWorkflowPurgeBreakdownCapped(rows[0])
  };
}

export type WorkflowPurgeBreakdownReport = {
  tenantsChecked: number;
  perTenant: {
    tenantId: string;
    breakdown: WorkflowPurgeBreakdown;
    capped: boolean;
  }[];
  /** Tenants whose numbers are a lower bound (more rows than the scan bound). */
  cappedTenants: string[];
  totals: WorkflowPurgeBreakdown;
  failed: TenantBatchFailure[];
  aborted: boolean;
};

export async function runWorkflowPurgeBreakdown(
  sql: Bun.SQL,
  ctx: { signal?: AbortSignal },
  options: WorkflowPurgeOptions = {}
): Promise<WorkflowPurgeBreakdownReport> {
  const all = await fetchRetentionTenants(sql);
  const tenants =
    options.onlyTenantId === undefined
      ? all
      : all.filter((tenant) => tenant.id === options.onlyTenantId);
  const report: WorkflowPurgeBreakdownReport = {
    tenantsChecked: tenants.length,
    perTenant: [],
    cappedTenants: [],
    totals: { ...EMPTY_WORKFLOW_PURGE_BREAKDOWN },
    failed: [],
    aborted: false
  };

  for (const tenant of tenants) {
    if (ctx.signal?.aborted) {
      report.aborted = true;
      break;
    }

    try {
      const { capped, ...breakdown } = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => readWorkflowPurgeBreakdown(tx, tenant.id),
        { workClass: "maintenance" }
      );

      report.perTenant.push({ tenantId: tenant.id, breakdown, capped });
      if (capped) report.cappedTenants.push(tenant.id);
      report.totals = addWorkflowPurgeBreakdowns(report.totals, breakdown);
    } catch (error) {
      // tx-swallow-ok: the read ran in its own withTenantOrThrow transaction,
      // which has already rolled back, so the next tenant starts clean.
      report.failed.push({
        tenantId: tenant.id,
        errorClass: errorClassOf(error)
      });
      log("error", "workflow.purge.breakdown_failed", {
        tenantId: tenant.id,
        errorClass: errorClassOf(error),
        sqlstate: sqlStateOf(error)
      });
    }
  }

  return report;
}

/** One human-readable line per scope (a tenant id or "TOTAL"). */
export function formatWorkflowPurgeBreakdownLine(
  scope: string,
  b: WorkflowPurgeBreakdown,
  lowerBound = false
): string {
  return (
    `workflow:purge BREAKDOWN ${scope}${lowerBound ? " (LOWER BOUND: scan bound reached)" : ""} — ` +
    `instances finishedPastPeriod=${b.instancesFinishedPastPeriod} ` +
    `heldByFloor=${b.instancesHeldByFloor} ` +
    `heldByReferrer=${b.instancesHeldByReferrer} ` +
    `(otherReferrer=${b.instancesHeldByOtherReferrer}) ` +
    `known referrers (hrAttendanceCorrection=${b.referrerHrAttendanceCorrection} ` +
    `procurementDocument=${b.referrerProcurementDocument} ` +
    `omesOperationRequest=${b.referrerOmesOperationRequest} ` +
    `omesAiEgressApproval=${b.referrerOmesAiEgressApproval}) ` +
    `heldByLegalHold=${b.instancesHeldByLegalHold} ` +
    `notTombstonable=${b.instancesNotTombstonable} ` +
    `eligible=${b.instancesEligible}; ` +
    `delegations endedPastPeriod=${b.delegationsEndedPastPeriod} ` +
    `citedByDecision=${b.delegationsCitedByDecision} ` +
    `heldByLegalHold=${b.delegationsHeldByLegalHold} ` +
    `eligible=${b.delegationsEligible}`
  );
}

/** The whole report: one line per tenant that has anything to say, then the total. */
export function formatWorkflowPurgeBreakdownReport(
  report: WorkflowPurgeBreakdownReport
): string[] {
  const lines = report.perTenant
    .filter(
      ({ breakdown }) =>
        breakdown.instancesFinishedPastPeriod +
          breakdown.delegationsEndedPastPeriod >
        0
    )
    .map(({ tenantId, breakdown, capped }) =>
      formatWorkflowPurgeBreakdownLine(`tenant=${tenantId}`, breakdown, capped)
    );

  lines.push(
    formatWorkflowPurgeBreakdownLine(
      "TOTAL",
      report.totals,
      report.cappedTenants.length > 0
    )
  );
  for (const failure of report.failed) {
    lines.push(
      `workflow:purge BREAKDOWN unavailable for tenant=${failure.tenantId} (${failure.errorClass}); the dry run above is unaffected`
    );
  }

  return lines;
}

/** Totals as flat numeric counters for the job telemetry (the JSON output). */
export function workflowPurgeBreakdownItemCounts(
  b: WorkflowPurgeBreakdown
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(b).map(([key, value]) => [`breakdown_${key}`, value])
  );
}
