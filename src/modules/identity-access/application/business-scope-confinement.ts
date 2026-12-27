/**
 * The two questions every row-confining module asks about its caller, answered
 * once (ADR-0181 section 2; `channel_accounts` was the first asker, then
 * `omnichannel_inbox` and `whatsapp_delivery` through it, `crm_leads` the
 * fourth).
 *
 *  1. Is the caller CONFINED? Any active, non-tenant business-scope
 *     assignment that has not ENDED confines, including one that has not
 *     STARTED yet (Issue #1171/#1270, fail-closed): every reader of this answer
 *     reads `true` as "show less", so the uncertain side is `true`.
 *  2. Which concrete scopes does the caller HOLD, with their descendants
 *     through the hierarchy port, bounded and fail-closed?
 *
 * Neither is an access decision. A caller still has to be allowed by the
 * chokepoint (`authorizeInTransaction`) for every scope a module acts on; these
 * only say WHERE to look. A truncated candidate list hides rows and never shows
 * more.
 *
 * Tenant-wide is not decided here either: "not confined AND holding the
 * permission key through a tenant-wide grant" is `holdsTenantWidePermissionKey`
 * (`auth-context.ts`), because ADR-0080 keeps a scoped grant's keys tenant-level
 * at the chokepoint.
 */
import type { BusinessScopeHierarchyPort } from "../../_shared/ports/business-scope-hierarchy-port";
import { normalizeUuidText } from "../../_shared/uuid-text";
import { SCOPE_NARROWING_ENABLED } from "../domain/scope-narrowing";
import { activeRoleGrants } from "./grant-source";

export type ConfinementScopeRef = { type: string; id: string };

/**
 * `type:id`, as `scope_type || ':' || scope_id::text` prints it, whatever the
 * spelling of the id. An id that is not a uuid simply matches no row.
 */
export function scopeRefKey(scope: ConfinementScopeRef): string {
  return `${scope.type}:${normalizeUuidText(scope.id)}`;
}

/** At most this many scopes are considered for one caller; past it the answer is truncated, which only ever HIDES rows (fail-closed). */
export const MAX_COVERED_SCOPE_CANDIDATES = 200;

/**
 * Whether the caller holds at least one active, non-tenant-wide scope
 * assignment that has not ENDED.
 *
 * `effective_from` is stamped by the database (microseconds, its own clock) and
 * compared with the request's `new Date()` (milliseconds, the application
 * host's clock): a request made within a millisecond of the grant, or on a host
 * whose clock runs behind the database's, judged a just-granted confinement
 * "not yet in force" and treated the caller as tenant-wide. A deliberately
 * future-dated confinement is the same question asked earlier: until it starts
 * the caller holds no scope that COVERS anything, so they see the rows of no
 * scope rather than of every scope.
 */
export async function queryCallerScopeConfined(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId}
      AND tenant_user_id = ${tenantUserId}
      AND status = 'active'
      AND scope_type <> 'tenant'
      AND (effective_to IS NULL OR effective_to > ${now})
    LIMIT 1
  `) as unknown[];

  return rows.length > 0;
}

/**
 * Whether ending one assignment lifts its person's limit, now or later: it is a
 * live confinement, as {@link queryCallerScopeConfined} counts them, and no other
 * one ends at the same time or after it. An assignment that confines nobody any
 * more lifts nothing.
 *
 * The live rows are locked first, so a second transaction that wants to end
 * another one of them waits, and then sees what is really left. Always in id
 * order, so two callers cannot wait for each other. The question is asked after
 * that, in a statement of its own, on the values and the clock of the database:
 * the wait can outlast an end date, the clock of the host can be off, and a
 * `Date` drops the microseconds.
 */
export async function endingLiftsConfinement(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  assignmentId: string
): Promise<boolean> {
  await tx`
    SELECT 1 FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId}
      AND tenant_user_id = ${tenantUserId}
      AND status = 'active'
      AND scope_type <> 'tenant'
      AND (effective_to IS NULL OR effective_to > clock_timestamp())
    ORDER BY id
    FOR UPDATE
  `;

  // Another one that ends no earlier than a live one is live as well.
  const rows = (await tx`
    SELECT 1 FROM awcms_business_scope_assignments ending
    WHERE ending.tenant_id = ${tenantId}
      AND ending.tenant_user_id = ${tenantUserId}
      AND ending.id = ${assignmentId}
      AND ending.status = 'active'
      AND ending.scope_type <> 'tenant'
      AND (ending.effective_to IS NULL OR ending.effective_to > clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM awcms_business_scope_assignments other
        WHERE other.tenant_id = ending.tenant_id
          AND other.tenant_user_id = ending.tenant_user_id
          AND other.id <> ending.id
          AND other.status = 'active'
          AND other.scope_type <> 'tenant'
          AND (other.effective_to IS NULL
               OR other.effective_to >= ending.effective_to)
      )
  `) as unknown[];

  return rows.length > 0;
}

/** The caller's own started, not-ended, non-tenant assignments (bounded). */
async function heldAssignmentScopes(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date
): Promise<ConfinementScopeRef[]> {
  const held = (await tx`
    SELECT scope_type, scope_id::text AS scope_id
    FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId}
      AND tenant_user_id = ${tenantUserId}
      AND status = 'active'
      AND scope_type <> 'tenant'
      AND effective_from <= ${now}
      AND (effective_to IS NULL OR effective_to > ${now})
    ORDER BY scope_type, scope_id
    LIMIT ${MAX_COVERED_SCOPE_CANDIDATES}
  `) as { scope_type: string; scope_id: string }[];

  return held.map((row) => ({ type: row.scope_type, id: row.scope_id }));
}

/**
 * Whether the person holds one of `scopes` through a scope assignment of their
 * own that has started and not ended. Asked for a scope and its ancestors, it
 * answers "is this a scope they hold, or one under a scope they hold?".
 *
 * One existence query rather than a scan of {@link heldAssignmentScopes}: that
 * list is truncated, and here a missing row would refuse instead of hide.
 */
export async function holdsAssignmentAtAny(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date,
  scopes: readonly ConfinementScopeRef[]
): Promise<boolean> {
  if (scopes.length === 0) return false;

  const rows = (await tx`
    SELECT 1 FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId}
      AND tenant_user_id = ${tenantUserId}
      AND status = 'active'
      AND scope_type <> 'tenant'
      AND effective_from <= ${now}
      AND (effective_to IS NULL OR effective_to > ${now})
      AND scope_type || ':' || scope_id::text IN (
        SELECT jsonb_array_elements_text(${scopes.map(scopeRefKey)}::jsonb)
      )
    LIMIT 1
  `) as unknown[];

  return rows.length > 0;
}

/**
 * The scopes of the caller's SCOPED GRANTS (ADR-0078), the other source of a
 * business-scope fact. Empty while scope-qualified evaluation is rolled back
 * (`SCOPE_NARROWING_ENABLED`): with it off a scoped grant mints no fact, so it
 * covers nothing and is not a candidate. Lifecycle and group membership come
 * from the one shared fragment, `activeRoleGrants`.
 */
async function heldGrantScopes(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string
): Promise<ConfinementScopeRef[]> {
  if (!SCOPE_NARROWING_ENABLED) return [];

  const rows = (await tx`
    SELECT DISTINCT g.scope_type, g.scope_id::text AS scope_id
    FROM (${activeRoleGrants(tx, tenantId)}) g
    WHERE g.tenant_user_id = ${tenantUserId}
      AND g.scope_type <> 'tenant'
    ORDER BY g.scope_type, scope_id
    LIMIT ${MAX_COVERED_SCOPE_CANDIDATES}
  `) as { scope_type: string; scope_id: string }[];

  return rows.map((row) => ({ type: row.scope_type, id: row.scope_id }));
}

/**
 * The scopes the caller holds as concrete `(type, id)` pairs a query can filter
 * on: their own started assignments, and (when `includeScopedGrants`) the scopes
 * of their scoped grants, each with its descendants through `hierarchy`. At most
 * {@link MAX_COVERED_SCOPE_CANDIDATES}; sequential, because `tx` is one
 * connection.
 *
 * A candidate is NOT a decision. The module decides each one at the chokepoint,
 * so an ABAC deny or a scoped grant that does not confer the key removes it
 * exactly as it would for a single request.
 */
export async function queryHeldScopeCandidates(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date,
  hierarchy: BusinessScopeHierarchyPort,
  options: { includeScopedGrants?: boolean } = {}
): Promise<ConfinementScopeRef[]> {
  const held = [
    ...(await heldAssignmentScopes(tx, tenantId, tenantUserId, now)),
    ...(options.includeScopedGrants
      ? await heldGrantScopes(tx, tenantId, tenantUserId)
      : [])
  ];
  const candidates = new Map<string, ConfinementScopeRef>();

  for (const scope of held) {
    if (candidates.size >= MAX_COVERED_SCOPE_CANDIDATES) break;

    candidates.set(`${scope.type}:${scope.id}`, scope);

    const resolution = await hierarchy.resolveScope(
      tx,
      tenantId,
      scope.type,
      scope.id
    );

    for (const descendant of resolution.descendantScopes) {
      if (candidates.size >= MAX_COVERED_SCOPE_CANDIDATES) break;

      candidates.set(`${descendant.scopeType}:${descendant.scopeId}`, {
        type: descendant.scopeType,
        id: descendant.scopeId
      });
    }
  }

  return [...candidates.values()];
}
