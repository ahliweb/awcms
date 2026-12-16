/**
 * The lead funnel reporting projection: refresh and read (Issue #1681,
 * ADR-0153 section 4 and L10, test T-R1; ADR-0194).
 *
 * WRITE side: `refreshLeadFunnel` calls `awcms_crm_lead_funnel_refresh`
 * (sql/953), the ONLY writer of `awcms_crm_lead_funnel_daily` and
 * `awcms_crm_lead_funnel_state`. The job role holds EXECUTE on it and no table
 * privilege.
 *
 * READ side: `readLeadFunnel` reads only the projection, only for the pipelines
 * it is given, and always for the CURRENT definition version. Which pipelines a
 * caller may see is decided one layer up (`scopedFunnelReport` in
 * `lead-scope.ts`, ADR-0181); this file never decides access and is never
 * called from a route directly.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  errorClassOf,
  fetchActiveTenants,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { JobContext } from "../../../lib/jobs/job-runner";
import {
  CRM_LEAD_FUNNEL_DEFINITION_VERSION,
  FUNNEL_DAY_ZONE_BASIS,
  FUNNEL_MAX_ROWS,
  type FunnelQuery
} from "../domain/crm-lead-funnel";

export type FunnelRefreshOutcome = {
  mode: "rebuild" | "incremental";
  buckets: number;
  watermark: string | null;
};

export async function refreshLeadFunnel(
  tx: Bun.SQL,
  tenantId: string,
  options: { rebuild?: boolean } = {}
): Promise<FunnelRefreshOutcome> {
  const rows = (await tx`
    SELECT mode, buckets, watermark
    FROM awcms_crm_lead_funnel_refresh(
      ${tenantId}::uuid,
      ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}::integer,
      ${options.rebuild === true}::boolean
    )
  `) as {
    mode: "rebuild" | "incremental";
    buckets: number;
    watermark: Date | string | null;
  }[];
  const row = rows[0];

  if (row === undefined) {
    throw new Error("The funnel refresh function returned no row.");
  }

  return {
    mode: row.mode,
    buckets: Number(row.buckets),
    watermark:
      row.watermark === null ? null : new Date(row.watermark).toISOString()
  };
}

export type FunnelCell = {
  pipelineId: string;
  revisionId: string;
  day: string;
  kind: string;
  toCategory: string;
  transitions: number;
};

export type FunnelTotal = {
  kind: string;
  toCategory: string;
  transitions: number;
};

export type FunnelReport = {
  definitionVersion: number;
  dayZoneBasis: typeof FUNNEL_DAY_ZONE_BASIS;
  from: string;
  to: string;
  /** When the projection was last refreshed for this tenant; `null` before the first refresh. */
  asOf: string | null;
  /** The sum, over the pipelines the caller may see and the window, of each (kind, target category). */
  totals: FunnelTotal[];
  cells: FunnelCell[];
  /** `true` when the window held more cells than one response carries; `totals` are still exact. */
  truncated: boolean;
};

/** Statements a funnel read runs; the query-budget test pins it so it cannot grow with the data. */
export const FUNNEL_READ_STATEMENTS = 3;

/**
 * Reads the projection for `pipelineIds` (`null` = every pipeline of the tenant,
 * for a tenant-wide caller; `[]` runs no query and answers empty).
 */
export async function readLeadFunnel(
  tx: Bun.SQL,
  tenantId: string,
  query: FunnelQuery,
  pipelineIds: readonly string[] | null
): Promise<FunnelReport> {
  const empty: FunnelReport = {
    definitionVersion: CRM_LEAD_FUNNEL_DEFINITION_VERSION,
    dayZoneBasis: FUNNEL_DAY_ZONE_BASIS,
    from: query.from,
    to: query.to,
    asOf: null,
    totals: [],
    cells: [],
    truncated: false
  };

  if (pipelineIds !== null && pipelineIds.length === 0) return empty;

  const ids = pipelineIds === null ? null : tx.array([...pipelineIds], "uuid");
  const named = query.pipelineId;
  const state = (await tx`
    SELECT refreshed_at
    FROM awcms_crm_lead_funnel_state
    WHERE tenant_id = ${tenantId}
      AND definition_version = ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}
  `) as { refreshed_at: Date | string }[];
  const totals = (await tx`
    SELECT kind, to_category, sum(transitions)::bigint AS transitions
    FROM awcms_crm_lead_funnel_daily
    WHERE tenant_id = ${tenantId}
      AND definition_version = ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}
      AND bucket_day BETWEEN ${query.from}::date AND ${query.to}::date
      AND (${named}::uuid IS NULL OR pipeline_id = ${named}::uuid)
      AND (${ids}::uuid[] IS NULL OR pipeline_id = ANY(${ids}::uuid[]))
    GROUP BY kind, to_category
    ORDER BY kind, to_category
  `) as { kind: string; to_category: string; transitions: string | number }[];
  const cells = (await tx`
    SELECT pipeline_id, revision_id, bucket_day::text AS day, kind, to_category,
           transitions
    FROM awcms_crm_lead_funnel_daily
    WHERE tenant_id = ${tenantId}
      AND definition_version = ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}
      AND bucket_day BETWEEN ${query.from}::date AND ${query.to}::date
      AND (${named}::uuid IS NULL OR pipeline_id = ${named}::uuid)
      AND (${ids}::uuid[] IS NULL OR pipeline_id = ANY(${ids}::uuid[]))
    ORDER BY bucket_day DESC, pipeline_id, revision_id, kind, to_category
    LIMIT ${FUNNEL_MAX_ROWS + 1}
  `) as {
    pipeline_id: string;
    revision_id: string;
    day: string;
    kind: string;
    to_category: string;
    transitions: string | number;
  }[];
  const truncated = cells.length > FUNNEL_MAX_ROWS;

  return {
    ...empty,
    asOf:
      state[0] === undefined
        ? null
        : new Date(state[0].refreshed_at).toISOString(),
    totals: totals.map((row) => ({
      kind: row.kind,
      toCategory: row.to_category,
      transitions: Number(row.transitions)
    })),
    cells: cells.slice(0, FUNNEL_MAX_ROWS).map((row) => ({
      pipelineId: row.pipeline_id,
      revisionId: row.revision_id,
      day: row.day,
      kind: row.kind,
      toCategory: row.to_category,
      transitions: Number(row.transitions)
    })),
    truncated
  };
}

// ---------------------------------------------------------------------------
// The scheduled job.
// ---------------------------------------------------------------------------

export type LeadFunnelRefreshResult = {
  tenantsChecked: number;
  rebuilt: number;
  incremental: number;
  buckets: number;
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
};

/** Thrown inside a dry-run transaction so it rolls back after the figures were taken. */
class DryRunRollback extends Error {
  constructor(readonly outcome: FunnelRefreshOutcome) {
    super("dry run: rolled back");
  }
}

export type LeadFunnelRefreshOptions = {
  /** Rebuild every tenant from the transition table instead of the incremental pass. */
  rebuild?: boolean;
};

/**
 * One pass per ACTIVE tenant (a suspended tenant has nobody reading its
 * report; it is rebuilt on its first pass once it is active again, because its
 * watermark is old and the overlap re-reads only what it missed). The dry run
 * performs the same refresh and ROLLS IT BACK, so its figures are exactly what a
 * real run would write.
 */
export async function runLeadFunnelRefresh(
  sql: Bun.SQL,
  ctx: JobContext,
  options: LeadFunnelRefreshOptions = {}
): Promise<LeadFunnelRefreshResult> {
  const tenants = await fetchActiveTenants(sql);
  const result: LeadFunnelRefreshResult = {
    tenantsChecked: 0,
    rebuilt: 0,
    incremental: 0,
    buckets: 0,
    failedTenants: [],
    aborted: false
  };

  for (const tenant of tenants) {
    if (ctx.signal.aborted) {
      result.aborted = true;
      break;
    }

    try {
      let outcome: FunnelRefreshOutcome;

      if (ctx.dryRun) {
        try {
          outcome = await withTenantOrThrow(
            sql,
            tenant.id,
            async (tx) => {
              throw new DryRunRollback(
                await refreshLeadFunnel(tx, tenant.id, {
                  rebuild: options.rebuild
                })
              );
            },
            { workClass: "maintenance" }
          );
        } catch (error) {
          if (!(error instanceof DryRunRollback)) throw error;

          outcome = error.outcome;
        }
      } else {
        outcome = await withTenantOrThrow(
          sql,
          tenant.id,
          (tx) =>
            refreshLeadFunnel(tx, tenant.id, { rebuild: options.rebuild }),
          { workClass: "maintenance" }
        );
      }

      result.tenantsChecked += 1;
      result.buckets += outcome.buckets;

      if (outcome.mode === "rebuild") result.rebuilt += 1;
      else result.incremental += 1;
    } catch (error) {
      result.failedTenants.push({
        tenantId: tenant.id,
        errorClass: errorClassOf(error)
      });
    }
  }

  return result;
}
