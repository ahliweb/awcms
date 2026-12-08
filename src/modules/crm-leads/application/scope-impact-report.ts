/**
 * The impact report of ADR-0181 (Issue #1739, section 7): who stops seeing
 * which leads when the business-scope confinement is ON, computed BEFORE it is
 * turned on for a tenant. Read-only: it issues no INSERT, UPDATE or DELETE.
 *
 * ## What it answers
 *
 * Today every `crm_leads` permission is tenant-wide, so a person confined to a
 * brand or an office sees every brand's leads. With the confinement ON they see
 * the leads of the pipelines whose scope they cover. The report counts, per
 * tenant:
 *
 *   - the leads, split into tenant-wide pipelines (visible to tenant-wide
 *     callers only), scoped pipelines whose scope the hierarchy port resolves,
 *     and scoped pipelines whose scope it CANNOT resolve (visible to no
 *     confined caller: only `office` resolves today, so these are the pipelines
 *     a tenant must re-scope);
 *   - the callers who hold `crm_leads.leads.read` and are NOT tenant-wide (a
 *     scope-confined person, or one whose key comes only from a scoped grant),
 *     how many of them would lose sight of at least one lead, and the largest
 *     number of leads one of them would lose.
 *
 * ## What it deliberately does not do
 *
 * No name, no e-mail, no contact value, no per-person list: counts only. It
 * does not evaluate an ABAC `deny` policy (that needs the person's session), so
 * the "would still see" side is an UPPER bound; the chokepoint can only remove
 * more, never add. The coverage it uses is the one the runtime uses: held
 * started assignments and scoped grants plus their descendants (`exact` and
 * `descendant`; never `ancestor`).
 */
import type { BusinessScopeHierarchyPort } from "../../_shared/ports/business-scope-hierarchy-port";
import {
  fetchGrantedPermissionKeys,
  holdsTenantWidePermissionKey
} from "../../identity-access/application/auth-context";
import {
  queryCallerScopeConfined,
  queryHeldScopeCandidates
} from "../../identity-access/application/business-scope-confinement";
import { SCOPE_NARROWING_ENABLED } from "../../identity-access/domain/scope-narrowing";

type Sql = Bun.SQL;

/** The key the runtime's list decides on; the report's notion of "who reads leads". */
const READ_KEY = "crm_leads.leads.read";

/** At most this many callers are examined per tenant; the rest are counted, not examined. */
export const MAX_EXAMINED_CALLERS = 500;

/** At most this many active people are scanned per tenant (the report says when there were more). */
export const MAX_SCANNED_PEOPLE = 5_000;

export type ScopeImpactReport = {
  tenantId: string;
  /** Live, non-deleted leads of the tenant. */
  leads: number;
  leadsOfTenantWidePipelines: number;
  leadsOfScopedPipelines: number;
  /** Leads of a pipeline whose scope the hierarchy port cannot resolve: visible to NO confined caller. */
  leadsOfUnresolvedScopePipelines: number;
  pipelinesWithUnresolvedScope: number;
  /** Callers holding `crm_leads.leads.read` who are not tenant-wide (confined, or scoped-grant only). */
  affectedCallers: number;
  /** Of the examined ones, how many would stop seeing at least one lead. */
  callersLosingSight: number;
  /** The most leads one examined caller would stop seeing. */
  maxLeadsLostByOneCaller: number;
  /** Callers beyond {@link MAX_EXAMINED_CALLERS}, counted but not examined. */
  callersNotExamined: number;
  /** Active people beyond {@link MAX_SCANNED_PEOPLE}, not even scanned (0 for every ordinary tenant). */
  peopleNotScanned: number;
  /** True while the report cannot see an ABAC deny: the "still sees" side is an upper bound. */
  upperBound: true;
};

/**
 * `now` is the instant "started" and "ended" are judged at, the same instant the
 * runtime's own confinement test uses.
 */
export async function buildScopeImpactReport(
  tx: Sql,
  tenantId: string,
  now: Date,
  hierarchy: BusinessScopeHierarchyPort
): Promise<ScopeImpactReport> {
  const pipelines = (await tx`
    SELECT p.id, p.scope_type, p.scope_id::text AS scope_id,
           count(l.id) FILTER (WHERE l.deleted_at IS NULL)::int AS leads
    FROM awcms_crm_pipelines p
    LEFT JOIN awcms_crm_leads l
      ON l.tenant_id = p.tenant_id AND l.pipeline_id = p.id
    WHERE p.tenant_id = ${tenantId}
    GROUP BY p.id, p.scope_type, p.scope_id
  `) as {
    id: string;
    scope_type: string | null;
    scope_id: string | null;
    leads: number;
  }[];
  const leadsOf = new Map(pipelines.map((p) => [p.id, p.leads]));
  const total = pipelines.reduce((sum, p) => sum + p.leads, 0);
  let wide = 0;
  let scoped = 0;
  let unresolvedLeads = 0;
  let unresolvedPipelines = 0;

  for (const pipeline of pipelines) {
    if (!pipeline.scope_type || !pipeline.scope_id) {
      wide += pipeline.leads;
      continue;
    }

    scoped += pipeline.leads;

    const resolution = await hierarchy.resolveScope(
      tx,
      tenantId,
      pipeline.scope_type,
      pipeline.scope_id
    );

    if (!resolution.resolved) {
      unresolvedLeads += pipeline.leads;
      unresolvedPipelines += 1;
    }
  }

  // Everyone who holds the read key by ANY grant, and whether it is tenant-wide.
  // Asked of `identity_access` (the grant readers are its own and gated), one
  // person at a time: a dry run, not a hot path, and bounded below.
  const people = (await tx`
    SELECT id FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId}
      AND status = 'active'
      AND principal_kind = 'user'
    ORDER BY id
    LIMIT ${MAX_SCANNED_PEOPLE + 1}
  `) as { id: string }[];
  const holders: { tenant_user_id: string; tenant_wide: boolean }[] = [];

  for (const person of people.slice(0, MAX_SCANNED_PEOPLE)) {
    const granted = await fetchGrantedPermissionKeys(tx, tenantId, person.id);

    if (!granted.has(READ_KEY)) continue;

    holders.push({
      tenant_user_id: person.id,
      tenant_wide: await holdsTenantWidePermissionKey(
        tx,
        tenantId,
        person.id,
        READ_KEY
      )
    });
  }

  let affected = 0;
  let examined = 0;
  let losing = 0;
  let maxLost = 0;

  for (const holder of holders) {
    const confined = await queryCallerScopeConfined(
      tx,
      tenantId,
      holder.tenant_user_id,
      now
    );

    // Tenant-wide today and tomorrow: not confined AND the key held tenant-wide.
    if (!confined && holder.tenant_wide) continue;

    affected += 1;

    if (examined >= MAX_EXAMINED_CALLERS) continue;

    examined += 1;

    const candidates = await queryHeldScopeCandidates(
      tx,
      tenantId,
      holder.tenant_user_id,
      now,
      hierarchy,
      { includeScopedGrants: SCOPE_NARROWING_ENABLED }
    );
    const covered = new Set(candidates.map((c) => `${c.type}:${c.id}`));
    let visible = 0;

    for (const pipeline of pipelines) {
      if (
        pipeline.scope_type &&
        pipeline.scope_id &&
        covered.has(`${pipeline.scope_type}:${pipeline.scope_id}`)
      ) {
        visible += leadsOf.get(pipeline.id) ?? 0;
      }
    }

    const lost = total - visible;

    if (lost > 0) losing += 1;
    if (lost > maxLost) maxLost = lost;
  }

  return {
    tenantId,
    leads: total,
    leadsOfTenantWidePipelines: wide,
    leadsOfScopedPipelines: scoped,
    leadsOfUnresolvedScopePipelines: unresolvedLeads,
    pipelinesWithUnresolvedScope: unresolvedPipelines,
    affectedCallers: affected,
    callersLosingSight: losing,
    maxLeadsLostByOneCaller: maxLost,
    callersNotExamined: affected - examined,
    peopleNotScanned: Math.max(0, people.length - MAX_SCANNED_PEOPLE),
    upperBound: true
  };
}
