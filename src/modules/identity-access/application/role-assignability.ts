/**
 * The `assignable` flag on the role read model (ADR-0191 section 3 "Admin
 * flows", section 5 step 5).
 *
 * A role is assignable to others by the ACTING tenant user when it is not a
 * system role (system roles are never assigned, ADR-0053) and every permission
 * key it confers is within the actor's tenant-wide holdings. The arithmetic is
 * the write path's own: {@link countKeysOverGranterBound}, including the
 * `owner` exception, so the flag cannot drift from what the grant paths do.
 *
 * ## Advisory, computed in every switch mode
 *
 * The flag is computed whatever `IDENTITY_ACCESS_GRANTER_BOUND_MODE` says: it is
 * a UI hint, not the enforcement point. In `report` and `off` the server still
 * accepts a grant the flag marks `false`; the screens therefore MARK such roles
 * (disabled, with a reason) rather than hide them, and say so.
 *
 * ## Cost
 *
 * Three queries however many roles: the actor's holdings (owner probe plus the
 * tenant-wide key set, read once and memoized) and ONE query for every listed
 * role's permissions. No lock is taken: a read must not queue behind a role
 * edit, and the write path re-checks under `FOR SHARE` at grant time, so a stale
 * `true` costs a refusal, never a wrong grant.
 */
import {
  countKeysOverGranterBound,
  fetchPermissionsByRole,
  type GranterHoldings
} from "./granter-bounds";

export type RoleAssignabilityInput = { id: string; isSystem: boolean };

/** The ids of the listed roles the actor may hand to someone else. */
export async function resolveAssignableRoleIds(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  roles: readonly RoleAssignabilityInput[]
): Promise<Set<string>> {
  const candidates = roles.filter((role) => !role.isSystem);
  const permissions = await fetchPermissionsByRole(
    tx,
    tenantId,
    candidates.map((role) => role.id)
  );
  const memo = new Map<string, GranterHoldings>();
  const assignable = new Set<string>();

  for (const role of candidates) {
    const over = await countKeysOverGranterBound(
      tx,
      tenantId,
      actorTenantUserId,
      permissions.get(role.id) ?? [],
      memo
    );

    if (over === 0) assignable.add(role.id);
  }

  return assignable;
}
