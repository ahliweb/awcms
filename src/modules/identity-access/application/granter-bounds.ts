/**
 * The bound on a role grant: what a granter hands out may not exceed what the
 * granter holds (ADR-0191 section 1, step 3a).
 *
 * ## The rule
 *
 * The permission keys a target role confers MUST be a subset of the granter's
 * BOUND, which is the set of keys the granter holds through TENANT-WIDE grants
 * in force now, directly or through a group. A key held only inside one business
 * scope is not in the bound: the grants these paths write are tenant-wide, so
 * counting it would hand a scope-confined permission out tenant-wide (ADR-0080).
 * ABAC allow and deny policies are conditions, not sets, and are not compared.
 *
 * ## The `owner` exception
 *
 * A granter who holds the `owner` system role through a tenant-wide grant in
 * force has as bound every permission a role of THIS tenant may hold (the
 * predicate `grantPermissionToRole` already applies): all tenant-scoped
 * permissions, and platform-scoped ones only in the platform tenant. The owner's
 * own seeded set omits keys a custom role may legitimately carry, so a plain
 * subset test would stop the owner composing such a role at all. System roles
 * stay unassignable and platform scope stays confined; this widens neither.
 *
 * ## The three-state switch
 *
 * `IDENTITY_ACCESS_GRANTER_BOUND_MODE`: `off` skips the check, `report` runs it
 * and records what it would have refused without refusing, `enforce` refuses with
 * {@link RoleNotWithinHoldingsError} (the caller maps it to 409
 * `ROLE_NOT_WITHIN_HOLDINGS`). Default `report` (ADR-0191 section 5 item 4: one
 * release in report mode first). `enforce` covers every ADR-0191 section 1 path plus role restore
 * (ADR-0191 step 3b): role to a person, role to a group, permission to a custom
 * role, adding ANOTHER person to a group that holds roles, invitation creation,
 * delegated-grant approval, registration approval and role restore (ADR-0191
 * amendment 1), and business-scope assignment (ADR-0191 amendment 4, below).
 * The impact report (step 4, `bun run identity-access:granter-bounds:report`,
 * `granter-bounds-impact-report.ts`) must be read before moving to `enforce`;
 * it also lists pending invitations and unredeemed delegated grants that exceed
 * their creator's holdings, because those are not re-checked at redemption
 * (amendment 1, decision B). The
 * self-assignment refusals of section 2 are NOT behind this switch.
 *
 * Writers that apply a role chosen and checked EARLIER with no acting
 * administrator at that moment (invitation acceptance, delegated-access
 * redemption) are bounded where the role was chosen, not where it lands; the
 * static gate `access:granter-bounds:check` pins that classification.
 *
 * ## A business-scope assignment (ADR-0191 amendment 4)
 *
 * The one grant here that is confined to a scope, so it has two rules, both
 * behind the switch:
 *
 *   - KEYS: the bound is the tenant-wide keys PLUS the keys of the granter's
 *     scoped grants at the assigned scope or an ancestor of it. A grant at a
 *     descendant is narrower than what is given and does not count.
 *   - SCOPE ({@link assertScopeWithinGranterBounds}): a granter confined to some
 *     scopes gives away only a scope they hold, or one under it. This is the
 *     rule that limits access today: a scope assignment says WHERE a person may
 *     act, and its role confers no permission key by itself (ADR-0080).
 *
 * ## Ending a business-scope assignment (ADR-0191 amendment 5)
 *
 * An assignment also confines, so ending a person's LAST live confinement lifts
 * the limit on them. The last one is the one that ends last: a second one that
 * ends earlier only delays the moment. Somebody who is confined may not do that,
 * for anybody, themselves included ({@link assertLastConfinementKept}). Who is
 * confined, and that a tenant-wide `owner` is free, is one definition for this
 * rule and the scope rule above. An end date is set when the assignment is made
 * and is not a revocation, so the expiry job is outside the rule.
 *
 * ## What the audit row carries
 *
 * The actor, the grant subject, the role or permission id, the path, and the
 * COUNT of keys over the bound. Never the keys themselves: the row and the 409
 * must not become a way to enumerate what the granter lacks.
 *
 * ## Why the refusal's audit row survives
 *
 * The routes catch the refusal INSIDE `withTenant`, which COMMITs on a normal
 * return, so the row written just before the throw persists. A caller that lets
 * the error escape `withTenant` loses the row with the rollback; none do.
 *
 * ## Concurrency
 *
 * The target role row is locked `FOR SHARE` while a grant of it is checked, and
 * `grantPermissionToRole` locks it `FOR UPDATE`, so a permission added
 * concurrently either precedes the check or waits for it.
 */
import { resolvePlatformTenant } from "../../../lib/tenant/platform-tenant";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { BusinessScopeReference } from "../../_shared/ports/business-scope-hierarchy-port";
import { SCOPE_NARROWING_ENABLED } from "../domain/scope-narrowing";
import {
  endingLiftsConfinement,
  holdsAssignmentAtAny,
  queryCallerScopeConfined,
  scopeRefKey
} from "./business-scope-confinement";
import { holdsTenantWidePermissionKey } from "./auth-context";
import { activeRoleGrants } from "./grant-source";
import { log } from "../../../lib/logging/logger";

const AUDIT_MODULE_KEY = "identity_access";

/** `attributes.rule` of the scope rule's audit rows. */
export const SCOPE_BOUND_RULE = "scope_not_within_holdings";

/** The key `POST .../business-scope/assignments` requires of the granter. */
const ASSIGN_SCOPE_KEY = "identity_access.business_scope_assignments.create";

/** `attributes.rule` of the audit rows about ending a confinement. */
export const LAST_CONFINEMENT_RULE = "last_confinement";

/** The key `POST .../business-scope/assignments/{id}/revoke` requires. */
export const REVOKE_SCOPE_KEY =
  "identity_access.business_scope_assignments.revoke";

export const GRANTER_BOUND_MODE_ENV = "IDENTITY_ACCESS_GRANTER_BOUND_MODE";

export const GRANTER_BOUND_MODES = ["off", "report", "enforce"] as const;
export type GranterBoundMode = (typeof GRANTER_BOUND_MODES)[number];

export const DEFAULT_GRANTER_BOUND_MODE: GranterBoundMode = "report";

const warnedModeValues = new Set<string>();

/**
 * Reads the switch. Unset or empty is the default (`report`). The value is
 * trimmed and must then match EXACTLY one of `off`, `report`, `enforce` (the
 * same lowercase spelling `config:validate` accepts). A non-empty value that
 * matches none FAILS CLOSED to `enforce` and is logged once per process: a typo
 * of `enforce` must not silently leave the bound in report mode.
 */
export function resolveGranterBoundMode(
  env: NodeJS.ProcessEnv = process.env
): GranterBoundMode {
  const raw = (env.IDENTITY_ACCESS_GRANTER_BOUND_MODE ?? "").trim();

  if (raw === "") return DEFAULT_GRANTER_BOUND_MODE;

  if ((GRANTER_BOUND_MODES as readonly string[]).includes(raw)) {
    return raw as GranterBoundMode;
  }

  if (!warnedModeValues.has(raw)) {
    warnedModeValues.add(raw);
    log("warning", "identity_access.granter_bound.invalid_mode", {
      moduleKey: "identity_access",
      envVar: GRANTER_BOUND_MODE_ENV,
      value: raw.slice(0, 40),
      using: "enforce",
      reason: "not one of off, report, enforce; failing closed"
    });
  }

  return "enforce";
}

/**
 * The grant would hand out more than the granter holds. Raised before any write.
 * The caller maps it to 409 `ROLE_NOT_WITHIN_HOLDINGS`. Names no permission key.
 */
export class RoleNotWithinHoldingsError extends Error {
  constructor() {
    super("The role confers more than you hold.");
    this.name = "RoleNotWithinHoldingsError";
  }
}

/**
 * A granter confined to some scopes would give away a scope they do not hold.
 * Raised before any write. The caller maps it to 409
 * `SCOPE_NOT_WITHIN_HOLDINGS`. Names no scope.
 */
export class ScopeNotWithinHoldingsError extends Error {
  constructor() {
    super("You do not hold this scope.");
    this.name = "ScopeNotWithinHoldingsError";
  }
}

/**
 * Somebody who is confined would end the live confinement of a person that no
 * other one outlasts or equals, which leaves them without a limit. Raised
 * before any write. The caller maps it to 409 `LAST_SCOPE_ASSIGNMENT`.
 */
export class LastConfinementError extends Error {
  constructor() {
    super("This would leave the person without a scope limit, now or later.");
    this.name = "LastConfinementError";
  }
}

/**
 * The business scope a grant is confined to, with its ancestors. Build it only
 * from a RESOLVED hierarchy answer: every ancestor listed here widens the bound.
 */
export type GranterBoundScope = BusinessScopeReference & {
  ancestorScopes: readonly BusinessScopeReference[];
};

/** The scopes at which a holding covers `scope`: itself and its ancestors. */
function coveringScopes(scope: GranterBoundScope): BusinessScopeReference[] {
  return [
    { scopeType: scope.scopeType, scopeId: scope.scopeId },
    ...scope.ancestorScopes
  ];
}

const refKey = (scope: BusinessScopeReference): string =>
  scopeRefKey({ type: scope.scopeType, id: scope.scopeId });

/** Which grant path asked; recorded in the audit row. */
export type GranterBoundPath =
  | "assign_role"
  | "assign_role_to_group"
  | "grant_permission_to_role"
  | "add_group_member"
  | "create_invitation"
  | "resend_invitation"
  | "approve_delegated_access"
  | "approve_registration"
  | "restore_role"
  | "assign_business_scope";

export type GranterBoundInput = {
  tenantId: string;
  granterTenantUserId: string;
  /** Roles about to be granted: the keys they confer must be within the bound. */
  roleIds?: readonly string[];
  /** Single permissions about to be added to a custom role. */
  permissionIds?: readonly string[];
  path: GranterBoundPath;
  /**
   * The scope the grant is confined to (a business-scope assignment). Omitted
   * for a tenant-wide grant, which only tenant-wide holdings can cover.
   */
  scope?: GranterBoundScope;
  /**
   * The audit row's subject: the person, group, role or request that receives.
   * Omitted when the receiving record does not exist yet (an invitation is
   * checked before it is written).
   */
  resourceType: string;
  resourceId?: string;
  correlationId?: string;
};

export type TargetPermission = { id: string; key: string; scope: string };

function keyOf(row: {
  module_key: string;
  activity_code: string;
  action: string;
}): string {
  return `${row.module_key}.${row.activity_code}.${row.action}`;
}

/** The keys the granter holds through TENANT-WIDE grants in force now. */
export async function fetchTenantWidePermissionKeySet(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string
): Promise<Set<string>> {
  const rows = (await tx`
    SELECT DISTINCT p.module_key, p.activity_code, p.action
    FROM (${activeRoleGrants(tx, tenantId)}) grants
    JOIN awcms_role_permissions rp ON rp.role_id = grants.role_id AND rp.tenant_id = ${tenantId}
    JOIN awcms_permissions p ON p.id = rp.permission_id
    JOIN awcms_roles r ON r.id = grants.role_id AND r.tenant_id = ${tenantId}
    WHERE grants.tenant_user_id = ${tenantUserId}
      AND grants.scope_type = 'tenant'
      AND r.deleted_at IS NULL
  `) as Array<{ module_key: string; activity_code: string; action: string }>;

  return new Set(rows.map(keyOf));
}

/**
 * The keys the granter's SCOPED grants in force now confer at exactly one of
 * `scopes` (the caller adds the ancestors). Empty while scope-qualified
 * evaluation is rolled back: a scoped grant covers no scope then, so it must not
 * widen a bound either. `enabled` exists so both states are tested.
 */
export async function fetchScopedPermissionKeySet(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  scopes: readonly BusinessScopeReference[],
  enabled: boolean = SCOPE_NARROWING_ENABLED
): Promise<Set<string>> {
  if (!enabled || scopes.length === 0) return new Set();

  const rows = (await tx`
    SELECT DISTINCT p.module_key, p.activity_code, p.action
    FROM (${activeRoleGrants(tx, tenantId)}) grants
    JOIN awcms_role_permissions rp ON rp.role_id = grants.role_id AND rp.tenant_id = ${tenantId}
    JOIN awcms_permissions p ON p.id = rp.permission_id
    JOIN awcms_roles r ON r.id = grants.role_id AND r.tenant_id = ${tenantId}
    WHERE grants.tenant_user_id = ${tenantUserId}
      AND grants.scope_type <> 'tenant'
      AND grants.scope_type || ':' || grants.scope_id::text IN (
        SELECT jsonb_array_elements_text(${scopes.map(refKey)}::jsonb)
      )
      AND r.deleted_at IS NULL
  `) as Array<{ module_key: string; activity_code: string; action: string }>;

  return new Set(rows.map(keyOf));
}

/**
 * Everybody who holds the `owner` system role through a tenant-wide grant in
 * force: a fragment for `FROM (...)`, never awaited alone.
 */
export function tenantWideOwners(tx: Bun.SQL, tenantId: string) {
  return tx`
    SELECT grants.tenant_user_id
    FROM (${activeRoleGrants(tx, tenantId)}) grants
    JOIN awcms_roles r ON r.id = grants.role_id AND r.tenant_id = ${tenantId}
    WHERE grants.scope_type = 'tenant'
      AND r.deleted_at IS NULL
      AND r.is_system = true
      AND r.role_code = 'owner'
  `;
}

/** Whether the granter holds the `owner` system role through a tenant-wide grant in force. */
export async function holdsOwnerRoleTenantWide(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 FROM (${tenantWideOwners(tx, tenantId)}) owners
    WHERE owners.tenant_user_id = ${tenantUserId}
    LIMIT 1
  `) as unknown[];

  return rows.length > 0;
}

/**
 * The permissions the target roles and single permissions confer. `lock`
 * (default true) takes the role rows `FOR SHARE`; the read-only impact report
 * (ADR-0191 step 4) passes `false` so it never locks anything.
 */
export async function fetchTargetPermissions(
  tx: Bun.SQL,
  tenantId: string,
  roleIds: readonly string[],
  permissionIds: readonly string[],
  options: { lock?: boolean } = {}
): Promise<TargetPermission[]> {
  const found = new Map<string, TargetPermission>();

  if (roleIds.length > 0) {
    // Lock the role rows first (FOR SHARE) so a permission added concurrently
    // by `grantPermissionToRole` (which takes FOR UPDATE) either precedes this
    // read or waits for the grant to finish.
    if (options.lock !== false) {
      await tx`
        SELECT 1 FROM awcms_roles
        WHERE tenant_id = ${tenantId} AND id = ANY(${roleIds as string[]}::uuid[])
        ORDER BY id
        FOR SHARE
      `;
    }

    const rows = (await tx`
      SELECT DISTINCT p.id, p.module_key, p.activity_code, p.action, p.scope
      FROM awcms_role_permissions rp
      JOIN awcms_permissions p ON p.id = rp.permission_id
      WHERE rp.tenant_id = ${tenantId}
        AND rp.role_id = ANY(${roleIds as string[]}::uuid[])
    `) as Array<{
      id: string;
      module_key: string;
      activity_code: string;
      action: string;
      scope: string;
    }>;

    for (const row of rows) {
      found.set(row.id, { id: row.id, key: keyOf(row), scope: row.scope });
    }
  }

  if (permissionIds.length > 0) {
    const rows = (await tx`
      SELECT id, module_key, activity_code, action, scope
      FROM awcms_permissions
      WHERE id = ANY(${permissionIds as string[]}::uuid[])
    `) as Array<{
      id: string;
      module_key: string;
      activity_code: string;
      action: string;
      scope: string;
    }>;

    for (const row of rows) {
      found.set(row.id, { id: row.id, key: keyOf(row), scope: row.scope });
    }
  }

  return [...found.values()];
}

/** Every listed role's permissions, grouped by role id, in a single query. */
export async function fetchPermissionsByRole(
  tx: Bun.SQL,
  tenantId: string,
  roleIds: readonly string[]
): Promise<Map<string, TargetPermission[]>> {
  const byRole = new Map<string, TargetPermission[]>();

  if (roleIds.length === 0) return byRole;

  const rows = (await tx`
    SELECT rp.role_id, p.id, p.module_key, p.activity_code, p.action, p.scope
    FROM awcms_role_permissions rp
    JOIN awcms_permissions p ON p.id = rp.permission_id
    WHERE rp.tenant_id = ${tenantId}
      AND rp.role_id = ANY(${roleIds as string[]}::uuid[])
  `) as Array<{
    role_id: string;
    id: string;
    module_key: string;
    activity_code: string;
    action: string;
    scope: string;
  }>;

  for (const row of rows) {
    const list = byRole.get(row.role_id) ?? [];

    list.push({
      id: row.id,
      key: `${row.module_key}.${row.activity_code}.${row.action}`,
      scope: row.scope
    });
    byRole.set(row.role_id, list);
  }

  return byRole;
}

/**
 * How many of the target's keys the granter may not hand out. Pure set
 * arithmetic over already-read facts, so the unit tests exercise every case
 * (subset, equal, one over, owner, scope-confined, group-derived) without a
 * database.
 *
 * `mayHold` is the owner-bound predicate: platform-scoped keys only in the
 * platform tenant.
 */
export function countKeysOverBound(
  targets: readonly TargetPermission[],
  bound: ReadonlySet<string>,
  owner: { isOwner: boolean; tenantIsPlatform: boolean }
): number {
  let over = 0;

  for (const target of targets) {
    if (owner.isOwner) {
      if (target.scope === "platform" && !owner.tenantIsPlatform) over += 1;
      continue;
    }

    if (!bound.has(target.key)) over += 1;
  }

  return over;
}

export type GranterHoldings = {
  isOwner: boolean;
  bound: Set<string>;
  /** Cached by the first owner check that needs it, so a memoized caller resolves it once. */
  tenantIsPlatform?: boolean;
};

/**
 * How many of `targets` the granter's CURRENT holdings do not cover (tenant-wide
 * ones only, unless `scopes` is given): the one place the owner exception, the
 * bound and the platform-scope rule are combined. Both the write paths
 * ({@link assertRolesWithinGranterBounds}) and the read-only impact report
 * (ADR-0191 step 4) call it, so the report cannot drift from the check.
 */
export async function countKeysOverGranterBound(
  tx: Bun.SQL,
  tenantId: string,
  granterTenantUserId: string,
  targets: readonly TargetPermission[],
  /**
   * Optional per-granter memo for a caller that checks many targets (the
   * read-only report, the `assignable` flag). Per call, per tenant, per
   * transaction: never share one across tenants, requests or transactions, since
   * it holds the holdings read at that moment and the platform-tenant answer.
   */
  memo?: Map<string, GranterHoldings>,
  /**
   * For a grant confined to a business scope: that scope and its ancestors. The
   * keys of the granter's scoped grants there count too. Omit it for a
   * tenant-wide grant.
   */
  scopes: readonly BusinessScopeReference[] = []
): Promise<number> {
  // The scopes are part of the memo key: a scoped set must never answer a
  // tenant-wide question, or a question about another scope.
  const memoKey =
    scopes.length === 0
      ? granterTenantUserId
      : JSON.stringify([granterTenantUserId, ...scopes.map(refKey)]);
  let holdings = memo?.get(memoKey);

  if (holdings === undefined) {
    const isOwner = await holdsOwnerRoleTenantWide(
      tx,
      tenantId,
      granterTenantUserId
    );

    holdings = {
      isOwner,
      bound: isOwner
        ? new Set<string>()
        : await fetchTenantWidePermissionKeySet(
            tx,
            tenantId,
            granterTenantUserId
          )
    };

    if (!isOwner && scopes.length > 0) {
      for (const key of await fetchScopedPermissionKeySet(
        tx,
        tenantId,
        granterTenantUserId,
        scopes
      )) {
        holdings.bound.add(key);
      }
    }

    memo?.set(memoKey, holdings);
  }

  const { isOwner, bound } = holdings;

  let tenantIsPlatform = holdings.tenantIsPlatform ?? false;

  if (
    isOwner &&
    holdings.tenantIsPlatform === undefined &&
    targets.some((target) => target.scope === "platform")
  ) {
    const platformTenant = await resolvePlatformTenant(tx);

    tenantIsPlatform =
      platformTenant !== null && platformTenant.tenantId === tenantId;
    holdings.tenantIsPlatform = tenantIsPlatform;
  }

  return countKeysOverBound(targets, bound, { isOwner, tenantIsPlatform });
}

/**
 * Refuses (`enforce`) or reports (`report`) a grant that exceeds the granter's
 * bound. Run inside the transaction, after the target checks and before the
 * first write. A no-op in `off`.
 *
 * @throws {RoleNotWithinHoldingsError} `enforce` only, when at least one key the
 *   grant confers is outside the granter's bound.
 */
export async function assertRolesWithinGranterBounds(
  tx: Bun.SQL,
  input: GranterBoundInput,
  mode: GranterBoundMode = resolveGranterBoundMode()
): Promise<void> {
  if (mode === "off") return;

  const targets = await fetchTargetPermissions(
    tx,
    input.tenantId,
    input.roleIds ?? [],
    input.permissionIds ?? []
  );

  if (targets.length === 0) return;

  const over = await countKeysOverGranterBound(
    tx,
    input.tenantId,
    input.granterTenantUserId,
    targets,
    undefined,
    input.scope === undefined ? [] : coveringScopes(input.scope)
  );

  if (over === 0) return;

  const enforcing = mode === "enforce";

  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    actorTenantUserId: input.granterTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: enforcing ? "grant_bound_refused" : "grant_bound_would_refuse",
    resourceType: input.resourceType,
    ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
    severity: "warning",
    message: enforcing
      ? "Grant refused: it confers more than the granter holds."
      : "Grant would be refused: it confers more than the granter holds (report mode).",
    attributes: {
      rule: "role_not_within_holdings",
      mode,
      path: input.path,
      roleIds: input.roleIds ?? [],
      permissionIds: input.permissionIds ?? [],
      keysOverBound: over,
      ...(input.scope === undefined ? {} : { scopeType: input.scope.scopeType })
    },
    correlationId: input.correlationId
  });

  if (enforcing) throw new RoleNotWithinHoldingsError();
}

export type GranterScopeBoundInput = {
  tenantId: string;
  granterTenantUserId: string;
  scope: GranterBoundScope;
  path: "assign_business_scope";
  resourceType: string;
  resourceId: string;
  correlationId?: string;
  /** Judges which of the granter's own scope assignments are in force. */
  now: Date;
};

/**
 * Whether the scope rule and the last-confinement rule limit the actor: the one
 * definition for both. Confined is asked as the row-confining modules ask it: a
 * scope assignment of their own that has not ended (one that has not started yet
 * confines and holds nothing), OR `actionKey` not held through a tenant-wide
 * grant. A tenant-wide `owner` is free all the same.
 */
async function isLimitedByConfinement(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  actionKey: string,
  now: Date
): Promise<boolean> {
  const confined =
    (await queryCallerScopeConfined(tx, tenantId, actorTenantUserId, now)) ||
    !(await holdsTenantWidePermissionKey(
      tx,
      tenantId,
      actorTenantUserId,
      actionKey
    ));

  return (
    confined &&
    !(await holdsOwnerRoleTenantWide(tx, tenantId, actorTenantUserId))
  );
}

/**
 * Refuses (`enforce`) or reports (`report`) a scope assignment by a granter who
 * is CONFINED to scopes that do not cover it. Same placement as
 * {@link assertRolesWithinGranterBounds}, and a no-op in `off`.
 *
 * Free: a granter who is not confined, and a tenant-wide `owner`. Only the
 * granter's own scope ASSIGNMENTS count as held: an assignment covers every
 * action at its scope, a scoped role grant only the actions of its role, so the
 * second does not justify handing out the first.
 *
 * The audit row carries the scope type, never the scope id.
 *
 * @throws {ScopeNotWithinHoldingsError} `enforce` only.
 */
export async function assertScopeWithinGranterBounds(
  tx: Bun.SQL,
  input: GranterScopeBoundInput,
  mode: GranterBoundMode = resolveGranterBoundMode()
): Promise<void> {
  if (mode === "off") return;

  const { tenantId, granterTenantUserId, now } = input;

  if (
    !(await isLimitedByConfinement(
      tx,
      tenantId,
      granterTenantUserId,
      ASSIGN_SCOPE_KEY,
      now
    ))
  ) {
    return;
  }

  if (
    await holdsAssignmentAtAny(
      tx,
      tenantId,
      granterTenantUserId,
      now,
      coveringScopes(input.scope).map((scope) => ({
        type: scope.scopeType,
        id: scope.scopeId
      }))
    )
  ) {
    return;
  }

  const enforcing = mode === "enforce";

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: granterTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: enforcing ? "grant_bound_refused" : "grant_bound_would_refuse",
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    severity: "warning",
    message: enforcing
      ? "Grant refused: it gives a scope the granter does not hold."
      : "Grant would be refused: it gives a scope the granter does not hold (report mode).",
    attributes: {
      rule: SCOPE_BOUND_RULE,
      mode,
      path: input.path,
      scopeType: input.scope.scopeType
    },
    correlationId: input.correlationId
  });

  if (enforcing) throw new ScopeNotWithinHoldingsError();
}

export type LastConfinementInput = {
  tenantId: string;
  actorTenantUserId: string;
  /** The assignment about to be ended, as the database holds it. */
  assignment: { id: string; tenantUserId: string; scopeType: string };
  correlationId?: string;
  /** Judges whether the ACTOR is confined; the target is judged by the database. */
  now: Date;
};

/**
 * Refuses (`enforce`) or reports (`report`) the revocation of a person's LAST
 * live confinement by an actor who is confined (ADR-0191 amendment 5). Run
 * inside the transaction, before the first write. A no-op in `off`.
 *
 * Free: an actor who is not confined; a tenant-wide `owner`; an assignment that
 * confines nobody (ended, or tenant-wide); and one that leaves another
 * confinement in place that ends no earlier, which may be one that has not
 * started yet. A permanent one is outlasted by a permanent one only.
 *
 * @throws {LastConfinementError} `enforce` only.
 */
export async function assertLastConfinementKept(
  tx: Bun.SQL,
  input: LastConfinementInput,
  mode: GranterBoundMode = resolveGranterBoundMode()
): Promise<void> {
  if (mode === "off") return;

  const { tenantId, actorTenantUserId, assignment, now } = input;

  if (
    !(await isLimitedByConfinement(
      tx,
      tenantId,
      actorTenantUserId,
      REVOKE_SCOPE_KEY,
      now
    ))
  ) {
    return;
  }

  if (
    !(await endingLiftsConfinement(
      tx,
      tenantId,
      assignment.tenantUserId,
      assignment.id
    ))
  ) {
    return;
  }

  const enforcing = mode === "enforce";

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: enforcing ? "grant_bound_refused" : "grant_bound_would_refuse",
    resourceType: "tenant_user",
    resourceId: assignment.tenantUserId,
    severity: "warning",
    message: enforcing
      ? "Revocation refused: it leaves the person without a confinement, now or later, and the actor is confined."
      : "Revocation would be refused: it leaves the person without a confinement, now or later, and the actor is confined (report mode).",
    attributes: {
      rule: LAST_CONFINEMENT_RULE,
      mode,
      path: "revoke_business_scope",
      scopeType: assignment.scopeType
    },
    correlationId: input.correlationId
  });

  if (enforcing) throw new LastConfinementError();
}

/** The grant paths that can raise a self-assignment refusal (ADR-0191 section 2). */
export type SelfAssignPath =
  "assign_role" | "assign_role_to_group" | "add_group_member";

export type SelfAssignRefusalInput = {
  tenantId: string;
  actorTenantUserId: string;
  path: SelfAssignPath;
  /** The record that would have received the grant: a person or a group. */
  resourceType: "tenant_user" | "user_group";
  resourceId: string;
  /** The role being granted. Omitted when adding a member (the group holds the roles). */
  roleId?: string;
  correlationId?: string;
};

/**
 * Records a self-assignment refusal (ADR-0191 section 3): the actor, the target,
 * the rule, warning severity, and no permission list. Called by the caller
 * immediately BEFORE it throws `SelfAssignmentError`; the route catches that
 * error inside `withTenant`, which commits on a normal return, so the row
 * persists (same reasoning as `assertRolesWithinGranterBounds`). Not behind the
 * report/enforce switch: the refusal itself is not.
 */
export async function recordSelfAssignRefusal(
  tx: Bun.SQL,
  input: SelfAssignRefusalInput
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    actorTenantUserId: input.actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "grant_self_assign_refused",
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    severity: "warning",
    message:
      "Grant refused: a role cannot reach the actor directly or through a group.",
    attributes: {
      rule: "self_assign",
      path: input.path,
      ...(input.roleId === undefined ? {} : { roleId: input.roleId })
    },
    correlationId: input.correlationId
  });
}
