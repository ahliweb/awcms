/**
 * Role (RBAC) WRITE logic for the admin management screen (Issue #171). Kept
 * separate from the READ-only `access-directory.ts` (owned by another slice):
 * every function here mutates and is HIGH-RISK, so each writes an audit event
 * and is gated by the caller's `identity_access.access_control.configure`
 * guard.
 *
 * ABAC ACTION NOTE: role CRUD and role↔permission management all authorize on
 * the seeded `configure` permission ("Manage roles and role permissions",
 * `identity_access` module.ts + `sql/005`), NOT distinct create/update/delete
 * permission keys. Those finer keys are not in the permission catalog and
 * cannot be added without a migration (out of scope for this slice), so
 * guarding on them would default-deny every actor — including the owner, who is
 * granted every catalogued permission. `configure` is a HIGH_RISK_ACTION, so
 * the audit posture is unchanged.
 *
 * Every function assumes it runs INSIDE `withTenant` (RLS FORCE is the real
 * tenant boundary) and after the ABAC guard has passed; each still filters
 * `tenant_id` explicitly (defense in depth) and scopes soft-delete reads to
 * `deleted_at IS NULL`.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { assertRolesWithinGranterBounds } from "./granter-bounds";
import { resolvePlatformTenant } from "../../../lib/tenant/platform-tenant";

const AUDIT_MODULE_KEY = "identity_access";
const AUDIT_RESOURCE_TYPE_ROLE = "role";
const AUDIT_RESOURCE_TYPE_PERMISSION = "role_permission";

const POSTGRES_UNIQUE_VIOLATION = "23505";
const POSTGRES_FK_VIOLATION = "23503";

/**
 * `role_code` is unique per tenant among LIVE roles
 * (`awcms_roles_tenant_code_key`, partial `WHERE deleted_at IS NULL`,
 * sql/005:45). A collision is caller-actionable — pick another code — so it
 * surfaces as 409, not an unhandled `PostgresError` (500).
 */
export class DuplicateRoleCodeError extends Error {
  constructor(roleCode: string) {
    super(`A role with code "${roleCode}" already exists for this tenant.`);
    this.name = "DuplicateRoleCodeError";
  }
}

/**
 * The `(tenant_id, role_id, permission_id)` grant already exists
 * (`awcms_role_permissions_key`, sql/005:64). Idempotent from the caller's
 * point of view but reported as 409 so the UI can tell "already granted" apart
 * from success.
 */
export class DuplicateRolePermissionError extends Error {
  constructor() {
    super("That permission is already granted to this role.");
    this.name = "DuplicateRolePermissionError";
  }
}

/** `permission_id` does not reference a row in the global permission catalog. */
export class PermissionNotFoundError extends Error {
  constructor() {
    super("permissionId does not reference a known permission.");
    this.name = "PermissionNotFoundError";
  }
}

export type RoleAdminRecord = {
  id: string;
  roleCode: string;
  roleName: string;
  isSystem: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type RoleRow = {
  id: string;
  role_code: string;
  role_name: string;
  is_system: boolean;
  created_at: Date;
  updated_at: Date;
};

function toRecord(row: RoleRow): RoleAdminRecord {
  return {
    id: row.id,
    roleCode: row.role_code,
    roleName: row.role_name,
    isSystem: row.is_system,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function fetchLiveRoleById(
  tx: Bun.SQL,
  tenantId: string,
  roleId: string
): Promise<RoleAdminRecord | null> {
  const rows = (await tx`
    SELECT id, role_code, role_name, is_system, created_at, updated_at
    FROM awcms_roles
    WHERE tenant_id = ${tenantId} AND id = ${roleId} AND deleted_at IS NULL
  `) as RoleRow[];

  return rows[0] ? toRecord(rows[0]) : null;
}

export type DeletedRoleView = {
  id: string;
  roleCode: string;
  roleName: string;
  isSystem: boolean;
};

/**
 * The tenant's soft-deleted roles (restore targets for the admin screen).
 * Bounded/low-cardinality config list, so no cursor.
 */
export async function listDeletedRoles(
  tx: Bun.SQL,
  tenantId: string
): Promise<DeletedRoleView[]> {
  const rows = (await tx`
    SELECT id, role_code, role_name, is_system
    FROM awcms_roles
    WHERE tenant_id = ${tenantId} AND deleted_at IS NOT NULL
    ORDER BY role_code
    LIMIT 100
  `) as Array<{
    id: string;
    role_code: string;
    role_name: string;
    is_system: boolean;
  }>;

  return rows.map((row) => ({
    id: row.id,
    roleCode: row.role_code,
    roleName: row.role_name,
    isSystem: row.is_system
  }));
}

// --- Permission catalog + role-permission reads (for the manage-permissions UI) ---

export type PermissionCatalogEntry = {
  id: string;
  moduleKey: string;
  activityCode: string;
  action: string;
  description: string | null;
};

type PermissionRow = {
  id: string;
  module_key: string;
  activity_code: string;
  action: string;
  description: string | null;
};

/**
 * The global permission catalog (`awcms_permissions` has no `tenant_id`; it is
 * platform-wide reference data), filtered to what the ACTING tenant may
 * actually hold. Bounded and low-cardinality, so no cursor.
 *
 * ## Why the filter exists — PROJECT_STATE §4 R8
 *
 * This used to return every row, so the role editor offered `scope: "platform"`
 * permissions (ADR-0053) to ordinary tenants, and `grantPermissionToRole`
 * accepted them.
 *
 * That was never privilege escalation: the chokepoint's platform gate still
 * refuses them at runtime, and it decides from a CODE-side declaration, so a
 * database row cannot lift it. What was missing is redundancy — and honesty. An
 * administrator could grant one, see it listed on the role, and conclude it
 * applies. It does not. A grant that appears given but can never take effect is
 * a wrong answer to "who can do what", which is exactly the answer the next
 * access review has to trust. ADR-0058 spent a whole document on that class.
 *
 * ## Why the question is about the TENANT, not the role
 *
 * A first design gave each role a `permission_scope` column. That is a finer
 * separation — it would let the platform tenant keep some roles that may hold
 * platform permissions and some that may not — but it is not R8, and it needs a
 * migration, a new column, and its own enforcement.
 *
 * The constraint R8 describes is simpler and already decided: a platform
 * permission may only ever be EXERCISED by the platform tenant. So the honest
 * filter is "is the acting tenant the platform tenant", which needs no schema
 * change at all and is exactly the predicate the runtime gate already applies.
 * The per-role column stays available for the day least privilege INSIDE the
 * platform tenant is the question being asked.
 */
export async function listPermissionCatalog(
  tx: Bun.SQL,
  options: { includePlatformScoped: boolean }
): Promise<PermissionCatalogEntry[]> {
  const rows = (
    options.includePlatformScoped
      ? await tx`
          SELECT id, module_key, activity_code, action, description
          FROM awcms_permissions
          ORDER BY module_key, activity_code, action
        `
      : await tx`
          SELECT id, module_key, activity_code, action, description
          FROM awcms_permissions
          WHERE scope = 'tenant'
          ORDER BY module_key, activity_code, action
        `
  ) as PermissionRow[];

  return rows.map((row) => ({
    id: row.id,
    moduleKey: row.module_key,
    activityCode: row.activity_code,
    action: row.action,
    description: row.description
  }));
}

/**
 * The permissions currently granted to each role, joined to the catalog — in
 * ONE round trip for the whole set.
 *
 * `/admin/roles` renders one grant panel per role, and awaiting
 * `listRolePermissions` inside that loop is an N+1 whose N is the tenant's
 * role count — sequential, because concurrent queries on a single transaction
 * connection leak it, so the latency is the sum rather than the max. A tenant
 * with 40 roles paid 40 round trips to render one screen.
 *
 * Every requested id gets an entry, empty array included. A caller that has to
 * tell "this role has no grants" from "this role was not in the result" would
 * reintroduce the per-role question this exists to remove.
 */
export async function listRolePermissionsForRoles(
  tx: Bun.SQL,
  tenantId: string,
  roleIds: readonly string[]
): Promise<Map<string, PermissionCatalogEntry[]>> {
  const byRole = new Map<string, PermissionCatalogEntry[]>();

  for (const roleId of roleIds) {
    byRole.set(roleId, []);
  }

  if (byRole.size === 0) {
    return byRole;
  }

  // `= ANY(tx.array(...))` rather than `IN ${…}`: a bare `${array}` binding
  // arrives at PostgreSQL as comma-joined TEXT (22P02), not as a list.
  const rows = (await tx`
    SELECT rp.role_id, p.id, p.module_key, p.activity_code, p.action, p.description
    FROM awcms_role_permissions rp
    JOIN awcms_permissions p ON p.id = rp.permission_id
    WHERE rp.tenant_id = ${tenantId}
      AND rp.role_id = ANY(${tx.array([...byRole.keys()], "uuid")})
    ORDER BY rp.role_id, p.module_key, p.activity_code, p.action
  `) as (PermissionRow & { role_id: string })[];

  for (const row of rows) {
    // Present by construction above; a row for an unrequested role cannot
    // occur, but dropping one silently would be worse than not creating it.
    const entries = byRole.get(row.role_id) ?? [];

    entries.push({
      id: row.id,
      moduleKey: row.module_key,
      activityCode: row.activity_code,
      action: row.action,
      description: row.description
    });

    byRole.set(row.role_id, entries);
  }

  return byRole;
}

// --- Writes ---

/** @throws {DuplicateRoleCodeError} `roleCode` is already taken by a live role. */
export async function createRole(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actorTenantUserId: string,
  input: { roleCode: string; roleName: string },
  correlationId?: string
): Promise<RoleAdminRecord> {
  let rows: RoleRow[];

  try {
    rows = (await tx.savepoint(
      (sp) => sp`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name, is_system)
      VALUES (${tenantId}, ${input.roleCode}, ${input.roleName}, false)
      RETURNING id, role_code, role_name, is_system, created_at, updated_at
    `
    )) as RoleRow[];
  } catch (error) {
    if (
      error instanceof Bun.SQL.PostgresError &&
      String(error.errno) === POSTGRES_UNIQUE_VIOLATION
    ) {
      throw new DuplicateRoleCodeError(input.roleCode);
    }
    throw error;
  }

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "create",
    resourceType: AUDIT_RESOURCE_TYPE_ROLE,
    resourceId: record.id,
    severity: "warning",
    message: `Role created: ${record.roleCode}.`,
    correlationId
  });

  return record;
}

/** Edits `role_name` only. Returns `null` when the role does not exist / is deleted. */
export async function updateRole(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  roleId: string,
  input: { roleName: string },
  correlationId?: string
): Promise<RoleAdminRecord | null> {
  const rows = (await tx`
    UPDATE awcms_roles
    SET role_name = ${input.roleName}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${roleId} AND deleted_at IS NULL
    RETURNING id, role_code, role_name, is_system, created_at, updated_at
  `) as RoleRow[];

  if (rows.length === 0) return null;

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "update",
    resourceType: AUDIT_RESOURCE_TYPE_ROLE,
    resourceId: record.id,
    severity: "warning",
    message: `Role updated: ${record.roleCode}.`,
    correlationId
  });

  return record;
}

export type SoftDeleteRoleResult =
  | { outcome: "deleted"; role: RoleAdminRecord }
  | { outcome: "not_found" }
  | { outcome: "system_blocked" };

/**
 * Soft-deletes a role. `is_system` roles (e.g. the seeded `owner`) are BLOCKED:
 * deleting them would strip the tenant's only administrator of their grants.
 * The block is checked before the UPDATE — the caller maps it to 409.
 */
export async function softDeleteRole(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  roleId: string,
  reason: string | null,
  correlationId?: string
): Promise<SoftDeleteRoleResult> {
  const existing = await fetchLiveRoleById(tx, tenantId, roleId);
  if (!existing) return { outcome: "not_found" };
  if (existing.isSystem) return { outcome: "system_blocked" };

  const rows = (await tx`
    UPDATE awcms_roles
    SET deleted_at = now(), deleted_by = ${actorTenantUserId},
        delete_reason = ${reason}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${roleId} AND deleted_at IS NULL
    RETURNING id, role_code, role_name, is_system, created_at, updated_at
  `) as RoleRow[];

  if (rows.length === 0) return { outcome: "not_found" };

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "delete",
    resourceType: AUDIT_RESOURCE_TYPE_ROLE,
    resourceId: record.id,
    severity: "warning",
    message: `Role soft-deleted: ${record.roleCode}.`,
    attributes: reason ? { reason } : undefined,
    correlationId
  });

  return { outcome: "deleted", role: record };
}

/**
 * Restores a soft-deleted role. Returns `null` when the role is not currently
 * soft-deleted (absent or already live) — the same 404-on-retry posture as the
 * email-template restore. `delete_reason` is kept for history.
 *
 * @throws {DuplicateRoleCodeError} its `role_code` was re-used by a live role
 *   while it was deleted (the partial unique index fires on restore).
 * @throws {RoleNotWithinHoldingsError} `enforce` mode only: the role confers
 *   more than the restorer holds tenant-wide.
 */
export async function restoreRole(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actorTenantUserId: string,
  roleId: string,
  correlationId?: string
): Promise<RoleAdminRecord | null> {
  // ADR-0191 amendment: restoring a role revives its permissions for EVERY
  // current holder (direct grants and group members added while it was
  // deleted), so the restorer must hold every permission of the role, as when
  // granting it. Behind the report/enforce switch; runs before the UPDATE. The
  // row is locked FOR UPDATE first (the helper then takes FOR SHARE on the same
  // row), and only a role that is actually soft-deleted is checked, so a retry
  // on a live or absent role stays a plain 404 with no audit row.
  const deleted = (await tx`
    SELECT 1 FROM awcms_roles
    WHERE tenant_id = ${tenantId} AND id = ${roleId} AND deleted_at IS NOT NULL
    FOR UPDATE
  `) as unknown[];

  if (deleted.length > 0) {
    await assertRolesWithinGranterBounds(tx, {
      tenantId,
      granterTenantUserId: actorTenantUserId,
      roleIds: [roleId],
      path: "restore_role",
      resourceType: AUDIT_RESOURCE_TYPE_ROLE,
      resourceId: roleId,
      correlationId
    });
  }

  let rows: RoleRow[];

  try {
    // Savepoint: a 23505 here must not abort the outer transaction, or the
    // follow-up SELECT below fails with 25P02 and a 500 escapes.
    rows = (await tx.savepoint(
      (sp) => sp`
      UPDATE awcms_roles
      SET deleted_at = NULL, deleted_by = NULL,
          restored_at = now(), restored_by = ${actorTenantUserId},
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${roleId} AND deleted_at IS NOT NULL
      RETURNING id, role_code, role_name, is_system, created_at, updated_at
    `
    )) as RoleRow[];
  } catch (error) {
    if (
      error instanceof Bun.SQL.PostgresError &&
      String(error.errno) === POSTGRES_UNIQUE_VIOLATION
    ) {
      // Read the (still-deleted) role_code for the error message.
      const conflict = (await tx`
        SELECT role_code FROM awcms_roles
        WHERE tenant_id = ${tenantId} AND id = ${roleId}
      `) as { role_code: string }[];
      throw new DuplicateRoleCodeError(conflict[0]?.role_code ?? "unknown");
    }
    throw error;
  }

  if (rows.length === 0) return null;

  const record = toRecord(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "restore",
    resourceType: AUDIT_RESOURCE_TYPE_ROLE,
    resourceId: record.id,
    severity: "warning",
    message: `Role restored: ${record.roleCode}.`,
    correlationId
  });

  return record;
}

export type GrantResult =
  | { outcome: "granted" }
  | { outcome: "role_not_found" }
  | { outcome: "system_blocked" }
  /** The permission is `scope: "platform"` and this is not the platform tenant. */
  | { outcome: "platform_scope_blocked" };

/**
 * Whether `tenantId` may hold `permissionId` at all.
 *
 * `scope: "tenant"` permissions: always. `scope: "platform"` permissions: only
 * the platform tenant, which is the same predicate the chokepoint applies at
 * runtime (ADR-0053). An unknown permission id answers TRUE and falls through
 * to the INSERT, whose foreign key raises `PermissionNotFoundError` — one place
 * decides "does this exist", and it is not this function.
 */
async function mayTenantHoldPermission(
  tx: Bun.SQL,
  tenantId: string,
  permissionId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT scope FROM awcms_permissions WHERE id = ${permissionId}
  `) as { scope: string }[];

  const scope = rows[0]?.scope;

  if (scope !== "platform") return true;

  const platformTenant = await resolvePlatformTenant(tx);

  return platformTenant !== null && platformTenant.tenantId === tenantId;
}

/**
 * Grants a catalogued permission to a live role.
 *
 * `is_system` roles (e.g. the seeded `owner`) are BLOCKED: their permission set
 * is an immutable invariant seeded at bootstrap. Allowing mutation via the API
 * would let a delegated `configure` holder alter the tenant's root role — the
 * same foot-gun `softDeleteRole` already blocks. The caller maps it to 409.
 *
 * @throws {RoleNotWithinHoldingsError} `enforce` mode only: the permission is
 *   not one the acting tenant user holds tenant-wide (ADR-0191 section 1(d)).
 * @throws {DuplicateRolePermissionError} the grant already exists (23505).
 * @throws {PermissionNotFoundError} `permissionId` is not in the catalog (the
 *   `permission_id` FK, 23503).
 */
export async function grantPermissionToRole(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actorTenantUserId: string,
  roleId: string,
  permissionId: string,
  correlationId?: string
): Promise<GrantResult> {
  const role = await fetchLiveRoleById(tx, tenantId, roleId);
  if (!role) return { outcome: "role_not_found" };
  if (role.isSystem) return { outcome: "system_blocked" };

  // R8, server side. The picker above is a UI; THIS is the control. Filtering a
  // dropdown stops an accident, not a hand-written request — and the whole point
  // of the finding is that a grant which can never take effect is a lie in the
  // access review, however it was made.
  if (!(await mayTenantHoldPermission(tx, tenantId, permissionId))) {
    return { outcome: "platform_scope_blocked" };
  }

  // ADR-0191 section 1(d): the permission being added must be one the granter
  // holds tenant-wide. The role row is locked FOR UPDATE first so a grant of
  // this role (which locks it FOR SHARE while checking) either precedes this
  // edit or waits for it. Behind the report/enforce switch.
  await tx`
    SELECT 1 FROM awcms_roles
    WHERE tenant_id = ${tenantId} AND id = ${roleId}
    FOR UPDATE
  `;
  await assertRolesWithinGranterBounds(tx, {
    tenantId,
    granterTenantUserId: actorTenantUserId,
    permissionIds: [permissionId],
    path: "grant_permission_to_role",
    resourceType: AUDIT_RESOURCE_TYPE_PERMISSION,
    resourceId: roleId,
    correlationId
  });

  try {
    await tx.savepoint(
      (sp) => sp`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      VALUES (${tenantId}, ${roleId}, ${permissionId})
    `
    );
  } catch (error) {
    if (error instanceof Bun.SQL.PostgresError) {
      if (String(error.errno) === POSTGRES_UNIQUE_VIOLATION) {
        throw new DuplicateRolePermissionError();
      }
      if (String(error.errno) === POSTGRES_FK_VIOLATION) {
        throw new PermissionNotFoundError();
      }
    }
    throw error;
  }

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "assign",
    resourceType: AUDIT_RESOURCE_TYPE_PERMISSION,
    resourceId: roleId,
    severity: "warning",
    message: `Permission granted to role ${role.roleCode}.`,
    attributes: { permissionId },
    correlationId
  });

  return { outcome: "granted" };
}

export type RevokeResult =
  | { outcome: "revoked" }
  | { outcome: "role_not_found" }
  | { outcome: "system_blocked" }
  | { outcome: "grant_not_found" };

/**
 * Revokes a permission from a live role. `is_system` roles are BLOCKED — see
 * {@link grantPermissionToRole}: stripping `access_control.*` from the seeded
 * `owner` role would lock the tenant out of its own administration. The caller
 * maps it to 409.
 */
export async function revokePermissionFromRole(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  roleId: string,
  permissionId: string,
  correlationId?: string
): Promise<RevokeResult> {
  const role = await fetchLiveRoleById(tx, tenantId, roleId);
  if (!role) return { outcome: "role_not_found" };
  if (role.isSystem) return { outcome: "system_blocked" };

  const rows = (await tx`
    DELETE FROM awcms_role_permissions
    WHERE tenant_id = ${tenantId} AND role_id = ${roleId}
      AND permission_id = ${permissionId}
    RETURNING id
  `) as { id: string }[];

  if (rows.length === 0) return { outcome: "grant_not_found" };

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: AUDIT_MODULE_KEY,
    action: "revoke",
    resourceType: AUDIT_RESOURCE_TYPE_PERMISSION,
    resourceId: roleId,
    severity: "warning",
    message: `Permission revoked from role ${role.roleCode}.`,
    attributes: { permissionId },
    correlationId
  });

  return { outcome: "revoked" };
}
