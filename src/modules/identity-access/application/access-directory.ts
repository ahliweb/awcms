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
  encodeIdCursor,
  encodeNameCursor,
  withDirection,
  type IdCursor,
  type NameCursor
} from "../../_shared/keyset-search";
import { maskIdentifierValue } from "../../profile-identity/domain/identifier";
import { activeRoleGrants } from "./grant-source";
import { resolveAssignableRoleIds } from "./role-assignability";
import { normalizePrincipalEmail } from "./principal-store";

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

export type TenantUserSortKey = "identifier" | "status" | "name";

export type TenantUserPageItem = TenantUserView & {
  /**
   * The profile's display name, or `null` when the caller may not read
   * profiles (`includeNames` false). A display name that is really an address
   * (an SSO just-in-time profile is created with `display_name = email`) comes
   * back MASKED, never raw.
   */
  displayName: string | null;
};

export type ListTenantUsersPageOptions = {
  /**
   * Issue #1727 \u2014 search text. Matches in exactly TWO ways, and no third:
   *
   * 1. a case-insensitive SUBSTRING of the profile's DISPLAY NAME;
   * 2. an EXACT match of the whole login identifier after the same
   *    `trim().toLowerCase()` normalization the platform's principal lookup uses
   *    (`normalizePrincipalEmail`).
   *
   * Never a substring or prefix of the login identifier: an address is personal
   * data, and "which addresses contain `rina`" is an enumeration oracle over
   * every address in the tenant (owner decision, 9 December 2026). The exact
   * form only confirms an address the caller already typed in full, and it
   * answers within the caller's own tenant (RLS FORCE) with the same shape
   * whether or not the address exists.
   */
  q?: string | null;
  /**
   * `true` ONLY when the caller also holds `profile_identity.profile_management.read`
   * (the page and the endpoint decide that in the same transaction). Default
   * `false`, fail-closed: `identity_access.access_control.read` ("Read roles,
   * permissions, and decision logs") does not entitle a caller to people's
   * names. Without it the name branch of `q` does not apply, `displayName` is
   * `null`, and `sort: "name"` falls back to the identifier order (sorting by
   * name would leak the names' order).
   */
  includeNames?: boolean;
  status?: "active" | "inactive";
  /** Only users holding this ACTIVE role code. */
  role?: string;
  sort?: TenantUserSortKey;
  dir?: "asc" | "desc";
  limit?: number;
  /** Issue #1727 \u2014 anchor user and direction of travel. */
  cursor?: IdCursor | null;
};

export type TenantUsersPage = {
  items: TenantUserPageItem[];
  /** Opaque cursor for the next page in the chosen order, or `null` on the last. */
  nextCursor: string | null;
  /** Opaque cursor for the previous page, or `null` on the first. */
  prevCursor: string | null;
};

/**
 * The sort expression for the MAIN row (`alias = ""`) or the cursor's ANCHOR
 * row (`alias = "a_"`, whose tables are aliased `a_tu`/`a_i`/`a_p`). A fixed
 * allow-list of literals: the sort key is the one part of the query that is not
 * a bound value, so it is never built from input.
 */
function userSortExpression(sort: TenantUserSortKey, alias: "" | "a_"): string {
  if (sort === "status") return `${alias}tu.status`;
  if (sort === "name") return `${alias}p.display_name`;
  return `${alias}i.login_identifier`;
}

type TenantUserPageRow = TenantUserRow & { display_name: string };

/** A display name that is an address (or the identifier itself) is masked like one. */
function displayNameForList(displayName: string, loginIdentifier: string) {
  // NFKC first: a full-width `＠` (U+FF20) is an `@` to a reader and must be
  // one to this guard (the SQL name branch normalizes the same way).
  const normalized = displayName.normalize("NFKC");
  const looksLikeAddress =
    normalized.includes("@") ||
    displayName.trim().toLowerCase() === loginIdentifier.trim().toLowerCase();

  return looksLikeAddress ? maskIdentifierValue(normalized) : displayName;
}

/**
 * One keyset page of the tenant's users (Issue #1727, ADR-0149), replacing the
 * old in-memory paging over a `LIMIT 100` slice.
 *
 * The cursor carries only the anchor user's id; the anchor's CURRENT sort key
 * is read by the query itself (see `encodeIdCursor`), so no name, address or
 * status is ever written into a URL. The login identifier is still returned
 * only masked.
 *
 * Accepted limits (audit of #1899, recorded on purpose):
 * - The exact-identifier form compares `lower(btrim(login_identifier))`, not the
 *   bare column: `login_identifier` is stored TRIMMED but not lower-cased
 *   (invitations and self-registration only `trim()`), so `= $1` would miss
 *   mixed-case addresses. The functional form cannot use the
 *   `(tenant_id, login_identifier)` index and scans one tenant's identities.
 * - JS `toLowerCase()` and PostgreSQL `lower()` can differ for exotic Unicode;
 *   the only effect is a false negative, never a false positive.
 * - The exact address typed into the box travels in the GET URL like every
 *   other list screen's `q`; the Referrer-Policy bounds where it can go.
 * - `sort: "identifier"` orders by the RAW identifier while the screen shows it
 *   masked (the behaviour of the API this replaced).
 * - The guard is a HEURISTIC on the shape of the name: it catches a name that
 *   contains `@` (after NFKC, so full-width `＠` counts) or equals the
 *   identifier. A name that is only an address's local part (`caca.local`) is
 *   not caught: it is a name its owner chose, and anyone holding the profile
 *   read permission already sees it on `/admin/profiles`.
 * - Names: an SSO just-in-time profile is created with `display_name = email`
 *   (`tenant-sso.ts`). Such a row is excluded from the name branch of the
 *   search and shown masked; the root cause (and backfill of old JIT profiles)
 *   is tracked separately.
 */
export async function listTenantUsersPage(
  tx: Bun.SQL,
  tenantId: string,
  options: ListTenantUsersPageOptions = {}
): Promise<TenantUsersPage> {
  const limit = Math.min(Math.max(options.limit ?? LIST_LIMIT, 1), LIST_LIMIT);
  const includeNames = options.includeNames === true;
  const requestedSort: TenantUserSortKey = options.sort ?? "identifier";
  const sort: TenantUserSortKey =
    requestedSort === "name" && !includeNames ? "identifier" : requestedSort;
  const dir = options.dir ?? "asc";
  const term = options.q ?? null;
  const pattern = containsPattern(term);
  const exactIdentifier = term === null ? null : normalizePrincipalEmail(term);
  const status = options.status ?? null;
  const role = options.role ?? null;
  const going = options.cursor?.direction === "before";
  const cursorId = options.cursor ? options.cursor.id : null;
  // Ascending in SQL terms: the requested direction, flipped when travelling back.
  const ascending = (dir === "asc") !== going;
  const mainSort = userSortExpression(sort, "");
  const anchorSort = userSortExpression(sort, "a_");

  const fetched = (await tx`
    SELECT
      tu.id,
      i.login_identifier,
      p.display_name,
      tu.status,
      COALESCE(
        array_agg(DISTINCT r.role_code) FILTER (WHERE r.id IS NOT NULL),
        '{}'
      ) AS roles
    FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    JOIN awcms_profiles p ON p.id = i.profile_id AND p.tenant_id = tu.tenant_id
    LEFT JOIN (${activeRoleGrants(tx, tenantId)}) g ON g.tenant_user_id = tu.id
    LEFT JOIN awcms_roles r
      ON r.id = g.role_id AND r.deleted_at IS NULL
    WHERE tu.tenant_id = ${tenantId}
      AND (${status}::text IS NULL OR tu.status = ${status})
      AND (
        ${pattern}::text IS NULL
        OR (
          ${includeNames}::boolean
          AND p.display_name ILIKE ${pattern} ESCAPE '\\'
          -- An SSO just-in-time profile is created with display_name = the
          -- address. That row is NOT a name: matching it would reopen the
          -- substring oracle over addresses this search exists to close.
          AND position('@' in normalize(p.display_name, NFKC)) = 0
          AND lower(btrim(p.display_name)) <> lower(btrim(i.login_identifier))
        )
        OR lower(btrim(i.login_identifier)) = ${exactIdentifier}::text
      )
      AND (
        ${cursorId}::uuid IS NULL
        OR (${tx.unsafe(mainSort)}, tu.id) ${tx.unsafe(ascending ? ">" : "<")} (
          SELECT ${tx.unsafe(anchorSort)}, a_tu.id
          FROM awcms_tenant_users a_tu
          JOIN awcms_identities a_i ON a_i.id = a_tu.identity_id
          JOIN awcms_profiles a_p
            ON a_p.id = a_i.profile_id AND a_p.tenant_id = a_tu.tenant_id
          WHERE a_tu.id = ${cursorId}::uuid AND a_tu.tenant_id = ${tenantId}
        )
      )
    GROUP BY tu.id, i.login_identifier, p.display_name, tu.status
    HAVING (${role}::text IS NULL OR bool_or(r.role_code = ${role}))
    ORDER BY ${tx.unsafe(mainSort)} ${tx.unsafe(ascending ? "ASC" : "DESC")}, tu.id ${tx.unsafe(ascending ? "ASC" : "DESC")}
    LIMIT ${limit + 1}
  `) as TenantUserPageRow[];

  const hasMore = fetched.length > limit;
  const kept = hasMore ? fetched.slice(0, limit) : fetched;
  // In the requested order, whichever way we travelled.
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
      loginIdentifierMasked: maskIdentifierValue(row.login_identifier),
      displayName: includeNames
        ? displayNameForList(row.display_name, row.login_identifier)
        : null,
      status: row.status,
      roles: row.roles ?? []
    })),
    nextCursor: laterExists && last ? encodeIdCursor(last.id) : null,
    prevCursor:
      earlierExists && first
        ? withDirection("before", encodeIdCursor(first.id))
        : null
  };
}

export type RoleView = {
  id: string;
  roleCode: string;
  roleName: string;
  isSystem: boolean;
  permissionCount: number;
  /**
   * Present only when the caller named the acting tenant user: whether that
   * actor may hand the role to someone else (ADR-0191, advisory; see
   * `role-assignability.ts`).
   */
  assignable?: boolean;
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
  /** The acting tenant user; when set, each item carries `assignable`. */
  actorTenantUserId?: string;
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

  const assignableIds =
    options.actorTenantUserId === undefined
      ? null
      : await resolveAssignableRoleIds(
          tx,
          tenantId,
          options.actorTenantUserId,
          rows.map((row) => ({ id: row.id, isSystem: row.is_system }))
        );

  return {
    items: rows.map((row) => ({
      id: row.id,
      roleCode: row.role_code,
      roleName: row.role_name,
      isSystem: row.is_system,
      permissionCount: row.permission_count,
      ...(assignableIds === null
        ? {}
        : { assignable: assignableIds.has(row.id) })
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
  tenantId: string,
  actorTenantUserId?: string
): Promise<RoleView[]> {
  return (
    await listRolesPage(
      tx,
      tenantId,
      actorTenantUserId === undefined ? {} : { actorTenantUserId }
    )
  ).items;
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
