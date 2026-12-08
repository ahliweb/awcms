/**
 * Read-only access-management directory (Issue #166, Stage 3b — ported from
 * awcms-mini's access-management reads, adapted to awcms's schema/scope).
 *
 * Three bounded list reads behind the admin RBAC/ABAC screens and their JSON
 * endpoints, all gated on `identity_access.access_control.read` ("Read roles,
 * permissions, and decision logs", seeded in `sql/005`):
 *
 * - `listTenantUsers`  — a tenant's users with their assigned role codes.
 * - `listRoles`        — a tenant's (non-deleted) roles with a permission count.
 * - `listAbacPolicies` — a tenant's ABAC policies.
 *
 * All are `LIMIT`-bounded low-cardinality config lists (same convention as
 * `listEmailTemplates`). Roles additionally page by keyset with search
 * (`listRolesPage`, Issue #1727) — a tenant can define hundreds of custom
 * roles, and the 100-row cap used to hide the rest. Every query is tenant-filtered
 * AND runs inside `withTenant` (RLS FORCE is the real boundary). Callers must
 * be inside a `withTenant` transaction and must have passed the ABAC guard.
 */
import {
  containsPattern,
  encodeNameCursor,
  withDirection,
  type NameCursor
} from "../../_shared/keyset-search";
import { maskIdentifierValue } from "../../profile-identity/domain/identifier";
import { activeRoleGrants } from "./grant-source";

const LIST_LIMIT = 100;

export type TenantUserView = {
  id: string;
  /** Masked — `login_identifier` is PII (usually an email). Never returned raw in a list. */
  loginIdentifierMasked: string;
  status: string;
  /** Assigned role codes (empty when the user holds no role). */
  roles: string[];
};

type TenantUserRow = {
  id: string;
  login_identifier: string;
  status: string;
  roles: string[] | null;
};

export async function listTenantUsers(
  tx: Bun.SQL,
  tenantId: string
): Promise<TenantUserView[]> {
  const rows = (await tx`
    SELECT
      tu.id,
      i.login_identifier,
      tu.status,
      COALESCE(
        array_agg(DISTINCT r.role_code) FILTER (WHERE r.id IS NOT NULL),
        '{}'
      ) AS roles
    FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    LEFT JOIN (${activeRoleGrants(tx, tenantId)}) g ON g.tenant_user_id = tu.id
    LEFT JOIN awcms_roles r
      ON r.id = g.role_id AND r.deleted_at IS NULL
    WHERE tu.tenant_id = ${tenantId}
    GROUP BY tu.id, i.login_identifier, tu.status
    ORDER BY i.login_identifier
    LIMIT ${LIST_LIMIT}
  `) as TenantUserRow[];

  return rows.map((row) => ({
    id: row.id,
    loginIdentifierMasked: maskIdentifierValue(row.login_identifier),
    status: row.status,
    roles: row.roles ?? []
  }));
}

export type RoleView = {
  id: string;
  roleCode: string;
  roleName: string;
  isSystem: boolean;
  permissionCount: number;
};

type RoleRow = {
  id: string;
  role_code: string;
  role_name: string;
  is_system: boolean;
  permission_count: number;
};

export type ListRolesPageOptions = {
  /**
   * Issue #1727 — search text, matched case-insensitively as a SUBSTRING of the
   * role code and role name. Wildcards in the text are escaped; see
   * `_shared/keyset-search.ts`.
   */
  q?: string | null;
  limit?: number;
  /** Issue #1727 — `(role_code, id)` position and direction of travel. */
  cursor?: NameCursor | null;
};

export type RolesPage = {
  items: RoleView[];
  /** Opaque cursor for the next page (later codes), or `null` on the last. */
  nextCursor: string | null;
  /** Opaque cursor for the previous page (earlier codes), or `null` on the first. */
  prevCursor: string | null;
};

/**
 * One keyset page of the tenant's live roles, ordered `(role_code, id)`.
 *
 * `limit + 1` rows are fetched so "more" is proven rather than guessed (see
 * `listAuditEventsPage`). The permission count is a per-role aggregate over the
 * page's own rows, not a second query.
 */
export async function listRolesPage(
  tx: Bun.SQL,
  tenantId: string,
  options: ListRolesPageOptions = {}
): Promise<RolesPage> {
  const limit = Math.min(Math.max(options.limit ?? LIST_LIMIT, 1), LIST_LIMIT);
  const pattern = containsPattern(options.q ?? null);
  const going = options.cursor?.direction === "before";
  const cursorKey = options.cursor ? options.cursor.key : null;
  const cursorId = options.cursor ? options.cursor.id : null;

  const fetched = (await tx`
    SELECT
      r.id,
      r.role_code,
      r.role_name,
      r.is_system,
      count(rp.id)::int AS permission_count
    FROM awcms_roles r
    LEFT JOIN awcms_role_permissions rp ON rp.role_id = r.id
    WHERE r.tenant_id = ${tenantId} AND r.deleted_at IS NULL
      AND (
        ${pattern}::text IS NULL
        OR r.role_code ILIKE ${pattern} ESCAPE '\\'
        OR r.role_name ILIKE ${pattern} ESCAPE '\\'
      )
      AND (
        ${cursorKey}::text IS NULL
        OR (r.role_code, r.id) ${tx.unsafe(going ? "<" : ">")} (${cursorKey}::text, ${cursorId}::uuid)
      )
    GROUP BY r.id, r.role_code, r.role_name, r.is_system
    ORDER BY r.role_code ${tx.unsafe(going ? "DESC" : "ASC")}, r.id ${tx.unsafe(going ? "DESC" : "ASC")}
    LIMIT ${limit + 1}
  `) as RoleRow[];

  const hasMore = fetched.length > limit;
  const kept = hasMore ? fetched.slice(0, limit) : fetched;
  // Ascending by code, whichever way we travelled.
  const rows = going ? kept.reverse() : kept;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const arrivedByCursor =
    options.cursor !== null && options.cursor !== undefined;
  const laterExists = going ? arrivedByCursor : hasMore;
  const earlierExists = going ? hasMore : arrivedByCursor;

  return {
    items: rows.map((row) => ({
      id: row.id,
      roleCode: row.role_code,
      roleName: row.role_name,
      isSystem: row.is_system,
      permissionCount: row.permission_count
    })),
    nextCursor:
      laterExists && last ? encodeNameCursor(last.role_code, last.id) : null,
    prevCursor:
      earlierExists && first
        ? withDirection("before", encodeNameCursor(first.role_code, first.id))
        : null
  };
}

export async function listRoles(
  tx: Bun.SQL,
  tenantId: string
): Promise<RoleView[]> {
  return (await listRolesPage(tx, tenantId)).items;
}

export type AbacPolicyView = {
  id: string;
  policyCode: string;
  effect: string;
  description: string | null;
  isActive: boolean;
};

type AbacPolicyRow = {
  id: string;
  policy_code: string;
  effect: string;
  description: string | null;
  is_active: boolean;
};

export async function listAbacPolicies(
  tx: Bun.SQL,
  tenantId: string
): Promise<AbacPolicyView[]> {
  const rows = (await tx`
    SELECT id, policy_code, effect, description, is_active
    FROM awcms_abac_policies
    WHERE tenant_id = ${tenantId}
    ORDER BY policy_code
    LIMIT ${LIST_LIMIT}
  `) as AbacPolicyRow[];

  return rows.map((row) => ({
    id: row.id,
    policyCode: row.policy_code,
    effect: row.effect,
    description: row.description,
    isActive: row.is_active
  }));
}
