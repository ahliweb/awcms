/**
 * Business-scope confinement of CRM leads (Issue #1739, ADR-0181).
 *
 * A lead has no scope of its own: its scope IS the `(scope_type, scope_id)` of
 * its pipeline (`awcms_crm_pipelines`), and a pipeline without one is
 * TENANT-WIDE, so its leads are tenant-wide leads. Whether a caller may reach a
 * lead is then one question asked at the chokepoint, not a second authorization
 * path:
 *
 * | caller                                                    | scoped pipeline's lead | tenant-wide pipeline's lead |
 * | --------------------------------------------------------- | ---------------------- | --------------------------- |
 * | TENANT-WIDE: not confined AND the key held tenant-wide    | yes                    | yes                         |
 * | CONFINED: anyone else (including a not-yet-started scope) | only if covered        | NEVER                       |
 *
 * "Covered" is `exact` or `descendant` (holding an office covers the offices
 * under it); `ancestor` is never accepted, so a person of a child office cannot
 * see the parent unit's leads. Every coverage decision is a call of
 * `authorizeInTransaction` with `requiredScopeType/Id` + the hierarchy port, so
 * an ABAC `deny` still wins, the decision log records the true reason, and
 * nothing here can turn a deny into an allow. This file only decides WHERE to
 * ask and WHAT to do with the answer.
 *
 * ## Uniform refusal
 *
 * A lead that does not exist, is outside the caller's scope, or belongs to a
 * tenant-wide pipeline the caller is confined from answers the SAME `404`
 * (`notFound("Lead")`), after the same lookup-then-decide sequence (a missing
 * lead still costs the confined caller one decision). `403` is never used for
 * scope, so it can never mean "it exists, but not for you". Mutations decide
 * BEFORE their idempotent runner, so a replayed `Idempotency-Key` of a caller
 * whose scope was since removed gets the `404` and not the stored success.
 *
 * ## Lists
 *
 * A confined list is never post-filtered. The covered scopes are resolved ONCE
 * per request (held assignments and scoped grants plus descendants through the
 * port, at most 200 candidates, memoised), the pipelines under them are fetched
 * in one statement (active first, then by id, at most {@link MAX_COVERED_PIPELINES};
 * a truncation is logged once per request), each DISTINCT pipeline scope is
 * decided once (never per lead), and the page query then carries
 * `pipeline_id = ANY(covered)`. A list that NAMES a pipeline decides that
 * pipeline directly instead, so the cap never hides a named, covered pipeline.
 * The statement count does not grow with the number of leads.
 *
 * ## The rollback switch
 *
 * `CRM_LEADS_SCOPE_ENFORCED=false` makes every caller tenant-wide (fail-open,
 * today's behaviour). It is read before any query and exists for one release.
 */
import { log } from "../../../lib/logging/logger";
import { resolveClientIp } from "../../../lib/security/rate-limit";
import { fail } from "../../_shared/api-response";
import type { TenantRouteHandlerContext } from "../../_shared/tenant-route";
import { authorizeInTransaction } from "../../identity-access/application/access-guard";
import { holdsTenantWidePermissionKey } from "../../identity-access/application/auth-context";
import {
  createAuthorizationReadCache,
  type AuthorizationReadCache
} from "../../identity-access/application/authorization-read-cache";
import {
  queryCallerScopeConfined,
  queryHeldScopeCandidates,
  type ConfinementScopeRef
} from "../../identity-access/application/business-scope-confinement";
import type { AccessRequest } from "../../identity-access/domain/access-control";
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import {
  CRM_LEAD_RESOURCE_TYPE,
  isCrmLeadsScopeEnforced
} from "../domain/crm-leads-constants";
import type { FunnelQuery } from "../domain/crm-lead-funnel";
import { readLeadFunnel, type FunnelReport } from "./lead-funnel";
import {
  countLeadsByStage,
  type StageCounts,
  type StageCountsFilter
} from "./lead-directory";
import { notFound } from "./route-support";

export type LeadScopeRef = ConfinementScopeRef;

export type LeadScopeGuard = Pick<
  AccessRequest,
  "moduleKey" | "activityCode" | "action"
>;

/**
 * The relations that satisfy a lead's scope (ADR-0181 section 2). `ancestor` is
 * deliberately absent and `tests/crm-leads-scope.test.ts` pins that it stays so.
 */
export const LEAD_SCOPE_RELATIONS = ["exact", "descendant"] as const;

/** The scope resolver the coverage check consults: the same adapter the business-scope assignment API uses. */
const HIERARCHY_PORT = officeScopeHierarchyPortAdapter;

/**
 * At most this many covered pipelines are filtered on; past it the answer is
 * truncated, which only ever HIDES rows (fail-closed).
 *
 * The number is the price of a list, not a product limit (Issue #1820, owner
 * decision of 8 December 2026: mitigate now, memoise later). Each DISTINCT
 * covered scope is one full chokepoint call, and a call re-resolves EVERY
 * scope the caller holds, so the cost is (decisions) x (held scopes) x ~3.3
 * statements. Measured by `crm-leads-scope-query-budget` as EXECUTED statements
 * (Issue #1830; the figures first quoted here, 420 / 2,535 / 4,875, counted
 * composed template literals), with one pipeline per held scope: N=10 401 and,
 * once capped, N=30 2,501 and N=60 4,841 (uncapped, composed: N=30 3,050 and
 * N=60 11,480; the old cap of 200 was about 10^5 at 200 held scopes). The worst
 * case now is 25 decisions x 200 held candidates, about 16,000 statements (8x
 * less than before); lowering the
 * constant lowers it in proportion. A caller who holds more pipelines than
 * this still reaches ANY single lead by its id (decided by the chokepoint with
 * every held scope as a fact); only the list is truncated, to the lowest
 * pipeline ids. Making the cost independent of the held scopes needs the
 * chokepoint to memoise the caller's scope facts, which is an ADR of its own
 * and is NOT done here.
 */
export const MAX_COVERED_PIPELINES = 25;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/**
 * Who is asking. A route handler builds it from its own request context, and an
 * admin screen from the same fields (`CrmLeadsScreenContext`), so both reach the
 * chokepoint (`authorizeInTransaction`, the hierarchy port attached) through the
 * one code path and a screen can never be more generous than its endpoint.
 */
export type LeadScopeActor = {
  tx: Bun.SQL;
  tenantId: string;
  tenantUserId: string;
  now: Date;
  /**
   * The chokepoint. Every call writes the decision log row of its outcome,
   * except that `recordDecision: false` skips a repeated ALLOW (a deny is
   * always logged, `access-guard.ts`).
   */
  decide: (
    request: AccessRequest,
    options?: { recordDecision?: boolean }
  ) => Promise<boolean>;
  /** Per-request answers; a decision is made once per `(key, scope)`. */
  memo: Map<string, Promise<unknown>>;
};

export type RouteActorContext = Pick<
  TenantRouteHandlerContext<unknown>,
  "tx" | "tenantId" | "tokenHash" | "auth" | "now" | "request" | "clientAddress"
>;

const routeActors = new WeakMap<Request, LeadScopeActor>();
const readCaches = new WeakMap<Request, AuthorizationReadCache>();

/** The actor of a route handler, one per request so the memo spans every probe of that request. */
export function leadScopeActorFor(context: RouteActorContext): LeadScopeActor {
  const existing = routeActors.get(context.request);

  if (existing) return existing;

  let readCache = readCaches.get(context.request);

  if (!readCache) {
    readCache = createAuthorizationReadCache();
    readCaches.set(context.request, readCache);
  }

  const actor: LeadScopeActor = {
    tx: context.tx,
    tenantId: context.tenantId,
    tenantUserId: context.auth.context.tenantUserId,
    now: context.now,
    decide: async (request, options) =>
      (
        await authorizeInTransaction(
          context.tx,
          context.tenantId,
          context.tokenHash,
          context.now,
          request,
          {
            clientIp: resolveClientIp(context.request, context.clientAddress),
            hierarchyPort: HIERARCHY_PORT,
            readCache,
            ...(options?.recordDecision === false
              ? { recordDecision: false }
              : {})
          }
        )
      ).allowed,
    memo: new Map()
  };

  routeActors.set(context.request, actor);

  return actor;
}

function once<T>(
  actor: LeadScopeActor,
  key: string,
  produce: () => Promise<T>
): Promise<T> {
  let pending = actor.memo.get(key) as Promise<T> | undefined;

  if (!pending) {
    pending = produce();
    actor.memo.set(key, pending);
  }

  return pending;
}

function guardKey(guard: LeadScopeGuard): string {
  return `${guard.moduleKey}.${guard.activityCode}.${guard.action}`;
}

/** The question put to the chokepoint for one scope: exact or descendant, never ancestor. */
export function leadScopeRequest(
  guard: LeadScopeGuard,
  scope: LeadScopeRef
): AccessRequest {
  return {
    ...guard,
    resourceType: CRM_LEAD_RESOURCE_TYPE,
    resourceAttributes: {
      requiredScopeType: scope.type,
      requiredScopeId: scope.id,
      requiredScopeRelations: [...LEAD_SCOPE_RELATIONS]
    }
  };
}

let warnedNotEnforced = false;

/**
 * The rollback switch is FAIL-OPEN, so the process says so loudly, once, the
 * first time it serves a lead request with the switch OFF (the start-time
 * warning of `config:validate` and `security:readiness` are the other two
 * voices). Never silent.
 */
function warnScopeNotEnforcedOnce(): void {
  if (warnedNotEnforced) return;

  warnedNotEnforced = true;

  log("error", "crm_leads.scope.not_enforced", {
    reason:
      "CRM_LEADS_SCOPE_ENFORCED=false: leads are NOT confined to the business scope of their pipeline; every caller is treated as tenant-wide (ADR-0181 rollback switch, fail-open). Turn it back on."
  });
}

/** Test-only: re-arm the once-per-process warning. */
export function resetScopeNotEnforcedWarningForTests(): void {
  warnedNotEnforced = false;
}

export type LeadAudience = "tenant_wide" | "confined";

/**
 * TENANT-WIDE needs BOTH no business-scope confinement AND the route's own key
 * held through a TENANT-WIDE grant: ADR-0080 keeps a scoped grant's keys
 * tenant-level at the chokepoint, so a person whose only grant is confined to
 * one office, with no assignment, would otherwise see every brand. Anyone else
 * is CONFINED and sees the scopes they cover, which may be none. With the
 * rollback switch OFF every caller is tenant-wide.
 */
export function audienceFor(
  actor: LeadScopeActor,
  guard: LeadScopeGuard
): Promise<LeadAudience> {
  if (!isCrmLeadsScopeEnforced()) {
    warnScopeNotEnforcedOnce();

    return Promise.resolve("tenant_wide");
  }

  return once(actor, `audience:${guardKey(guard)}`, async () => {
    const confined = await once(actor, "confined", () =>
      queryCallerScopeConfined(
        actor.tx,
        actor.tenantId,
        actor.tenantUserId,
        actor.now
      )
    );

    if (confined) return "confined";

    return (await holdsTenantWidePermissionKey(
      actor.tx,
      actor.tenantId,
      actor.tenantUserId,
      guardKey(guard)
    ))
      ? "tenant_wide"
      : "confined";
  });
}

/**
 * The refusal of a TENANT-WIDE-ONLY route (audit M3): `null` to go on for a
 * tenant-wide caller, else `403 ACCESS_DENIED` for a caller confined by business
 * scope. For the routes that change tenant-wide CONFIGURATION (the milestone
 * types and the typed extension declarations): they hold no lead and carry no
 * scope, so a caller confined to one brand must not be able to relabel or
 * archive the catalogue every brand records against, and the key alone cannot
 * say so (ADR-0080 keeps a scoped grant's keys tenant-level at the chokepoint).
 *
 * `403`, not the lead routes' `404`: there is no lead whose existence the answer
 * could hide, and a confined caller must not learn anything the lack of the key
 * would not tell it, so the answer is the same `ACCESS_DENIED` whatever the id
 * (it is decided BEFORE the id is looked up) and also on a replayed
 * `Idempotency-Key` (decided before the idempotent runner). The refusal is
 * routed through the chokepoint like the other confined refusals, so the
 * decision log carries a row for it.
 */
export async function refuseUnlessTenantWide(
  actor: LeadScopeActor,
  guard: LeadScopeGuard
): Promise<Response | null> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return null;

  await refuseTenantWideLead(actor, guard);

  return fail(403, "ACCESS_DENIED", "Access denied.");
}

/**
 * Whether the hierarchy port can RESOLVE the pipeline's scope right now (the
 * office exists, is live, is of this tenant). A scope that stops resolving
 * (office deactivated or deleted) makes the pipeline's leads invisible to every
 * confined caller, fail-closed (ADR-0181 section 1, ADR-0060): an assignment
 * row naming a gone office must not keep covering what that office held. For a
 * non-high-risk action the evaluator would still accept the EXACT scope of a
 * stale assignment, so this is asked here, once per scope per request.
 */
function scopeResolvable(
  actor: LeadScopeActor,
  scope: LeadScopeRef
): Promise<boolean> {
  return once(
    actor,
    `resolvable:${scope.type}:${scope.id.toLowerCase()}`,
    async () =>
      (
        await HIERARCHY_PORT.resolveScope(
          actor.tx,
          actor.tenantId,
          scope.type,
          scope.id
        )
      ).resolved
  );
}

/**
 * One decision per `(guard, scope)` of a request: the question is about the
 * SCOPE, never a lead id (a list would write a log row per lead). The decision
 * is always asked, so the log carries its true reason; a scope that does not
 * resolve then answers `false` whatever the chokepoint said.
 */
function scopeCovered(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  scope: LeadScopeRef,
  options: { recordDecision?: boolean } = {}
): Promise<boolean> {
  const quiet = options.recordDecision === false;

  return once(
    actor,
    `scope:${guardKey(guard)}:${scope.type}:${scope.id.toLowerCase()}${quiet ? ":quiet" : ""}`,
    async () => {
      const allowed = await actor.decide(
        leadScopeRequest(guard, scope),
        quiet ? { recordDecision: false } : undefined
      );

      return allowed && (await scopeResolvable(actor, scope));
    }
  );
}

/**
 * A lead of a tenant-wide pipeline is never a confined caller's. The refusal is
 * still routed through the chokepoint, so the decision log carries a real row
 * (the caller holds no tenant-wide scope), and the answer is `false` whatever
 * the chokepoint says: a confined caller never reaches such a lead.
 */
async function refuseTenantWideLead(
  actor: LeadScopeActor,
  guard: LeadScopeGuard
): Promise<false> {
  await once(actor, `unscoped:${guardKey(guard)}`, () =>
    actor.decide(
      leadScopeRequest(guard, { type: "tenant", id: actor.tenantId })
    )
  );

  return false;
}

/** The decision a confined caller costs for an id that names nothing, so a missing lead is not cheaper than a refused one. */
async function refuseMissing(
  actor: LeadScopeActor,
  guard: LeadScopeGuard
): Promise<false> {
  await once(actor, `missing:${guardKey(guard)}`, () =>
    actor.decide(
      leadScopeRequest(guard, { type: "crm_lead_missing", id: NIL_UUID })
    )
  );

  return false;
}

/**
 * Whether a CONFINED caller may act on something of `scope` (`null` = a
 * tenant-wide pipeline: never). A tenant-wide caller short-circuits upstream.
 */
async function confinedMayReach(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  scope: LeadScopeRef | null
): Promise<boolean> {
  return scope === null
    ? refuseTenantWideLead(actor, guard)
    : scopeCovered(actor, guard, scope);
}

/**
 * The scope of a lead's pipeline: `found: false` when there is no such lead in
 * this tenant (deleted and anonymised leads still have one: those answer by
 * their own state downstream, after the scope has been decided).
 */
export async function fetchLeadScope(
  tx: Bun.SQL,
  tenantId: string,
  leadId: string
): Promise<{ found: false } | { found: true; scope: LeadScopeRef | null }> {
  const rows = (await tx`
    SELECT p.scope_type, p.scope_id::text AS scope_id
    FROM awcms_crm_leads l
    JOIN awcms_crm_pipelines p ON p.tenant_id = l.tenant_id AND p.id = l.pipeline_id
    WHERE l.tenant_id = ${tenantId} AND l.id = ${leadId}
  `) as { scope_type: string | null; scope_id: string | null }[];
  const row = rows[0];

  if (!row) return { found: false };

  return {
    found: true,
    scope:
      row.scope_type && row.scope_id
        ? { type: row.scope_type, id: row.scope_id }
        : null
  };
}

/** The scope of a pipeline, by its own id (intake names a pipeline, not a lead). */
export async function fetchPipelineScope(
  tx: Bun.SQL,
  tenantId: string,
  pipelineId: string
): Promise<{ found: false } | { found: true; scope: LeadScopeRef | null }> {
  const rows = (await tx`
    SELECT scope_type, scope_id::text AS scope_id
    FROM awcms_crm_pipelines
    WHERE tenant_id = ${tenantId} AND id = ${pipelineId}
  `) as { scope_type: string | null; scope_id: string | null }[];
  const row = rows[0];

  if (!row) return { found: false };

  return {
    found: true,
    scope:
      row.scope_type && row.scope_id
        ? { type: row.scope_type, id: row.scope_id }
        : null
  };
}

/**
 * Whether the caller may reach this lead: `true` for a tenant-wide caller (a
 * lead that does not exist is the downstream's `404`, and asking costs nothing),
 * and for a confined caller only when the lead's pipeline scope is covered.
 */
export async function leadVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  leadId: string
): Promise<boolean> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return true;

  const lead = await fetchLeadScope(actor.tx, actor.tenantId, leadId);

  return lead.found
    ? confinedMayReach(actor, guard, lead.scope)
    : refuseMissing(actor, guard);
}

/** Every lead, or none: a merge names two, and one uncovered lead is the same `404`. */
export async function leadsVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  leadIds: readonly string[]
): Promise<boolean> {
  let visible = true;

  // Every id is asked even after a refusal, so the number of statements does
  // not tell which of the two was the uncovered one.
  for (const leadId of leadIds) {
    if (!(await leadVisible(actor, guard, leadId))) visible = false;
  }

  return visible;
}

/**
 * The scope a lead's prospective OWNER must cover (ADR-0181 section 4): the
 * lead's pipeline scope, or `null` for a tenant-wide pipeline (which no confined
 * person is eligible for). With the rollback switch OFF the old rule applies
 * (`null`, as before ADR-0181), so OFF changes nothing else.
 */
export function eligibilityScopeOf(
  scope: LeadScopeRef | null
): LeadScopeRef | null {
  return isCrmLeadsScopeEnforced() ? scope : null;
}

/**
 * The refusal of a pipeline CREATE (Issue #2153, ADR-0181 section 1): `null` to
 * go on, else the uniform `403 ACCESS_DENIED` of a confined caller.
 *
 * A pipeline's scope is what confines its leads, so a confined caller may only
 * create a pipeline inside a scope it covers (`exact` or `descendant`, never an
 * ancestor). A TENANT-WIDE pipeline (`scope === null`) is never a confined
 * caller's, and an uncovered, unresolvable or unknown scope is the SAME
 * answer, so a refusal never says whether the office exists. A tenant-wide
 * caller is not asked anything and is unchanged.
 *
 * The refusal is the one `refuseUnlessTenantWide` gives (a create names no
 * existing pipeline, so the `404` of a lead route has nothing to hide behind),
 * decided BEFORE the idempotent runner so a replayed `Idempotency-Key` of a
 * caller whose scope was since removed is refused and not given the stored
 * success. Every refusal goes through the chokepoint, so the decision log
 * carries its row.
 */
export async function refuseUnlessPipelineCreateAllowed(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  scope: LeadScopeRef | null
): Promise<Response | null> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return null;

  return (await confinedMayReach(actor, guard, scope))
    ? null
    : fail(403, "ACCESS_DENIED", "Access denied.");
}

/** Whether the caller may name this PIPELINE (intake). A missing pipeline costs the confined caller the same decision. */
export async function pipelineVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  pipelineId: string
): Promise<boolean> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return true;

  const pipeline = await fetchPipelineScope(
    actor.tx,
    actor.tenantId,
    pipelineId
  );

  return pipeline.found
    ? confinedMayReach(actor, guard, pipeline.scope)
    : refuseMissing(actor, guard);
}

/**
 * The leads a MERGE record names (survivor and absorbed), or `null` when there
 * is no such merge in this tenant. A rollback is addressed by the merge's id, so
 * its scope is the scope of both leads (one pipeline, hence one scope).
 */
export async function fetchMergeLeadIds(
  tx: Bun.SQL,
  tenantId: string,
  mergeId: string
): Promise<string[] | null> {
  const rows = (await tx`
    SELECT survivor_lead_id, absorbed_lead_id FROM awcms_crm_lead_merges
    WHERE tenant_id = ${tenantId} AND id = ${mergeId}
  `) as { survivor_lead_id: string; absorbed_lead_id: string }[];

  return rows[0] ? [rows[0].survivor_lead_id, rows[0].absorbed_lead_id] : null;
}

/** The lead a CONVERSION record belongs to, or `null` when there is no such conversion in this tenant. */
export async function fetchConversionLeadId(
  tx: Bun.SQL,
  tenantId: string,
  conversionId: string
): Promise<string | null> {
  const rows = (await tx`
    SELECT lead_id FROM awcms_crm_lead_conversions
    WHERE tenant_id = ${tenantId} AND id = ${conversionId}
  `) as { lead_id: string }[];

  return rows[0]?.lead_id ?? null;
}

/**
 * The uniform refusal for a route addressed by a record that BELONGS to leads
 * (a merge, a conversion, a contact link). `loadLeadIds` returns the leads the
 * record names, or `null` when there is no such record, and runs ONLY for a
 * confined caller (a tenant-wide one never needs it). A confined caller gets the
 * same `404` whether the record is missing or its leads are out of scope;
 * `what` is the noun the route's own not-found uses, so the two spell the same.
 */
export async function refuseUnlessRecordVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  what: string,
  loadLeadIds: () => Promise<readonly string[] | null>
): Promise<Response | null> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return null;

  const leadIds = await loadLeadIds();
  const visible =
    leadIds === null
      ? await refuseMissing(actor, guard)
      : await leadsVisible(actor, guard, leadIds);

  return visible ? null : notFound(what);
}

/**
 * Whether the caller may reach a row that a CONSUMER of leads stamped with its
 * lead's pipeline id (`crm_follow_up`, ADR-0183 section 3): `true` for a
 * tenant-wide caller (a row that does not exist is the consumer's own `404`,
 * and asking costs nothing), and for a confined caller only when the stamped
 * pipeline's scope is covered. A target that does not exist, one whose
 * pipeline is unknown (`null`), one of a tenant-wide pipeline and one whose
 * pipeline row is gone are the SAME `false`, each after one decision.
 */
export async function stampedTargetVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  target: { found: false } | { found: true; pipelineId: string | null }
): Promise<boolean> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return true;

  if (!target.found) return refuseMissing(actor, guard);

  if (target.pipelineId === null) return refuseTenantWideLead(actor, guard);

  const pipeline = await fetchPipelineScope(
    actor.tx,
    actor.tenantId,
    target.pipelineId
  );

  return pipeline.found
    ? confinedMayReach(actor, guard, pipeline.scope)
    : refuseMissing(actor, guard);
}

/**
 * The scope a person must cover to own work of `pipelineId`
 * ({@link eligibilityScopeOf} applied to the pipeline's own scope), or `null`
 * for an unknown or tenant-wide pipeline.
 */
export async function pipelineEligibilityScope(
  actor: LeadScopeActor,
  pipelineId: string
): Promise<LeadScopeRef | null> {
  if (!UUID.test(pipelineId)) return null;

  const pipeline = await fetchPipelineScope(
    actor.tx,
    actor.tenantId,
    pipelineId.toLowerCase()
  );

  return pipeline.found ? eligibilityScopeOf(pipeline.scope) : null;
}

/** The uniform refusal of a single-lead route: `null` to go on, else the `404` a missing lead gets. */
export async function refuseUnlessLeadVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  leadId: string
): Promise<Response | null> {
  return (await leadVisible(actor, guard, leadId)) ? null : notFound("Lead");
}

/** `refuseUnlessLeadVisible` for a route that names several leads. */
export async function refuseUnlessLeadsVisible(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  leadIds: readonly string[]
): Promise<Response | null> {
  return (await leadsVisible(actor, guard, leadIds)) ? null : notFound("Lead");
}

/**
 * The pipelines a caller may see under BOTH of two keys (Issue #1675: an export
 * needs `leads.export` AND `leads.read`, so no row leaves that the caller could
 * not read on screen). `null` is "no restriction" for that key, so the answer
 * is the other list; two lists are intersected; `[]` stays `[]`. Pure.
 */
export function intersectCoveredPipelineIds(
  first: readonly string[] | null,
  second: readonly string[] | null
): string[] | null {
  if (first === null) return second === null ? null : [...second];
  if (second === null) return [...first];

  const allowed = new Set(second);

  return first.filter((id) => allowed.has(id));
}

/**
 * The pipelines a CONFINED caller's list may filter on, or `null` for "no
 * restriction" (a tenant-wide caller). `[]` means nothing is covered: the query
 * is then not run and the page is empty.
 */
export async function coveredPipelineIds(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  requestedPipelineId: string | null = null
): Promise<string[] | null> {
  if ((await audienceFor(actor, guard)) === "tenant_wide") return null;

  // A list that NAMES a pipeline decides that pipeline directly (Issue #1820):
  // the question is the same chokepoint decision for the pipeline's scope, but
  // it does not depend on the (possibly truncated) covered set, so a covered
  // pipeline beyond MAX_COVERED_PIPELINES is still listed when it is named.
  // A pipeline that is missing, tenant-wide or uncovered is `[]`: an empty page,
  // like a pipeline with no leads.
  if (requestedPipelineId !== null) {
    const id = requestedPipelineId.toLowerCase();

    return once(actor, `covered-named:${guardKey(guard)}:${id}`, async () => {
      if (!UUID.test(id)) return [];

      const named = await fetchPipelineScope(actor.tx, actor.tenantId, id);

      if (!named.found || named.scope === null) return [];

      return (await scopeCovered(actor, guard, named.scope, {
        recordDecision: false
      }))
        ? [id]
        : [];
    });
  }

  return once(actor, `covered-pipelines:${guardKey(guard)}`, async () => {
    const candidates = (
      await queryHeldScopeCandidates(
        actor.tx,
        actor.tenantId,
        actor.tenantUserId,
        actor.now,
        HIERARCHY_PORT,
        { includeScopedGrants: true }
      )
    ).filter((scope) => UUID.test(scope.id));

    if (candidates.length === 0) return [];

    // One statement: the pipelines whose scope is one of the candidates. A
    // pipeline of no scope (tenant-wide) cannot match a pair, so it is excluded
    // by construction.
    const pipelines = (await actor.tx`
      SELECT p.id, p.scope_type, p.scope_id::text AS scope_id
      FROM awcms_crm_pipelines p
      JOIN unnest(
             ${actor.tx.array(
               candidates.map((scope) => scope.type),
               "text"
             )}::text[],
             ${actor.tx.array(
               candidates.map((scope) => scope.id.toLowerCase()),
               "uuid"
             )}::uuid[]
           ) AS c(scope_type, scope_id)
        ON p.scope_type = c.scope_type AND p.scope_id = c.scope_id
      WHERE p.tenant_id = ${actor.tenantId}
      ORDER BY (p.status <> 'active'), p.id
      LIMIT ${MAX_COVERED_PIPELINES + 1}
    `) as { id: string; scope_type: string; scope_id: string }[];
    const covered: string[] = [];

    // One more than the cap is fetched only to KNOW the answer is truncated.
    // Archived pipelines sort after active ones, so the cut falls on them first
    // (their leads stay readable; they are just the last to be listed).
    if (pipelines.length > MAX_COVERED_PIPELINES) {
      pipelines.length = MAX_COVERED_PIPELINES;
      await once(actor, "covered-truncated-logged", async () => {
        log("warning", "crm_leads.scope.covered_truncated", {
          tenantId: actor.tenantId,
          cap: MAX_COVERED_PIPELINES,
          candidateScopes: candidates.length,
          reason:
            "A confined caller holds more pipelines than the list covers; the list and the stage counts see the first cap (active first, by id). A named pipeline is decided directly and is not affected."
        });
      });
    }

    // Sequential: `tx` is one connection. One decision per DISTINCT scope.
    // The ALLOW rows of these candidate probes are not logged
    // (`recordDecision: false`, Issue #1820): a list would otherwise append one
    // per covered scope, every time it is read. A DENY is logged whatever the
    // option says, and the lead routes' own decisions (one lead, `scopeCovered`
    // without the option) still log both.
    for (const pipeline of pipelines) {
      if (
        await scopeCovered(
          actor,
          guard,
          { type: pipeline.scope_type, id: pipeline.scope_id },
          { recordDecision: false }
        )
      ) {
        covered.push(pipeline.id);
      }
    }

    return covered;
  });
}

/**
 * The per-stage lead counts of the caller (audit M4, ADR-0181 section 5): THE
 * way to count leads by stage, for the endpoint and the list screen alike. A
 * count with no scope predicate hands a confined caller the size of every other
 * scope's funnel, and the counting statement used to receive its covered
 * pipelines from each caller, so each caller could forget them or pass another
 * list. This function resolves them ITSELF (`coveredPipelineIds`, memoised per
 * request, so the list that runs next costs nothing extra) and takes none from
 * its caller: the filter type has no `pipelineIds`, and the object handed to the
 * counter is built field by field, so a smuggled property cannot reach it. An
 * empty cover runs no counting query and answers all zeros; a tenant-wide caller
 * counts without a scope predicate.
 *
 * `scripts/crm-leads-scope-check.ts` requires the stage-counts route and the
 * list loader to name this function and forbids every other handler or loader
 * to call `countLeadsByStage` directly.
 */
export async function scopedStageCounts(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  filter: Omit<StageCountsFilter, "pipelineIds">
): Promise<StageCounts> {
  // A named pipeline is decided directly (so the count of a pipeline beyond the
  // cap is exact); without one the counts cover the same truncated set as the
  // list (an under-count for a caller above MAX_COVERED_PIPELINES, logged).
  const covered = await coveredPipelineIds(actor, guard, filter.pipelineId);

  return countLeadsByStage(actor.tx, actor.tenantId, {
    pipelineId: filter.pipelineId,
    ownerTenantUserId: filter.ownerTenantUserId,
    unassigned: filter.unassigned,
    sourceKind: filter.sourceKind,
    name: filter.name,
    pipelineIds: covered
  });
}

/**
 * The funnel report of the caller (Issue #1681, ADR-0194, ADR-0181 section 5):
 * THE way to read the funnel projection. The projection is aggregated per
 * pipeline, so a confined caller is answered from the rows of the pipelines it
 * COVERS and from nothing else: no figure of any other pipeline, no tenant-wide
 * total, no pipeline of no scope. The covered pipelines are resolved HERE
 * (`coveredPipelineIds`, memoised per request) and the route passes none.
 *
 * Returns `null` when a CONFINED caller covers nothing, or names a pipeline it
 * does not cover (or that does not exist): the route answers the uniform `404`
 * of the lead routes, so a confined caller cannot tell "nothing of yours" from
 * "no such pipeline" and learns no count. A tenant-wide caller is always
 * answered (an empty report is an answer).
 */
export async function scopedFunnelReport(
  actor: LeadScopeActor,
  guard: LeadScopeGuard,
  query: FunnelQuery
): Promise<FunnelReport | null> {
  const covered = await coveredPipelineIds(actor, guard, query.pipelineId);

  if (covered !== null && covered.length === 0) return null;

  return readLeadFunnel(actor.tx, actor.tenantId, query, covered);
}
