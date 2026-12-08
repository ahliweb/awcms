import type { APIRoute } from "astro";

import { fail, ok } from "../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../lib/database/client";
import { withTenant } from "../../../../lib/database/tenant-context";
import { hashSessionToken } from "../../../../lib/auth/session-token";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../modules/identity-access/application/access-guard";
import {
  decodeIdCursor,
  parseSearchTerm
} from "../../../../modules/_shared/keyset-search";
import {
  listTenantUsersPage,
  type TenantUserSortKey
} from "../../../../modules/identity-access/application/access-directory";

const PROFILE_READ_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "read" as const
};

const SORT_KEYS: readonly TenantUserSortKey[] = [
  "identifier",
  "status",
  "name"
];
const STATUSES = ["active", "inactive"] as const;
const MAX_ROLE_CODE_FILTER_LENGTH = 100;

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "read" as const
};

/**
 * `GET /api/v1/users` — the tenant's users with their assigned role codes
 * (Issue #166). Read-only; `login_identifier` is masked (PII). Gated on
 * `identity_access.access_control.read`.
 *
 * Keyset page (Issue #1727, ADR-0149): `q`, `status`, `role`, `sort`
 * (`identifier` default, `status`, `name`), `dir`, `cursor`, `limit` (1 to
 * 100); the response carries `nextCursor` and `prevCursor`. `q` matches the
 * profile display name as a substring and the WHOLE login identifier exactly
 * (normalized) \u2014 never a substring of the identifier (owner decision,
 * 9 December 2026). The cursor carries only an anchor user id, never a name or
 * an address.
 */
export const GET: APIRoute = async ({ request, cookies, url }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId)
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  if (!token) return fail(401, "AUTH_REQUIRED", "Authentication required.");

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();

  return withTenant(sql, tenantId, async (tx) => {
    const auth = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      READ_GUARD
    );
    if (!auth.allowed) return auth.denied;

    // Issue #1727 \u2014 every query parameter is validated AFTER the authorization
    // decision, so a caller who may not read users learns nothing about this
    // endpoint's query shape. A malformed cursor is a 400, never "page 1".
    const search = parseSearchTerm(url.searchParams.get("q"));
    if (!search.ok) {
      return fail(
        400,
        "VALIDATION_ERROR",
        search.reason === "too_long"
          ? "q must be at most 100 characters."
          : "q contains characters that are not allowed."
      );
    }

    const statusParam = url.searchParams.get("status");
    const status = STATUSES.find((value) => value === statusParam);
    if (statusParam !== null && status === undefined) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "status must be one of active, inactive."
      );
    }

    const roleParam = url.searchParams.get("role");
    if (
      roleParam !== null &&
      (roleParam.trim() === "" ||
        roleParam.length > MAX_ROLE_CODE_FILTER_LENGTH ||
        roleParam.includes("\u0000"))
    ) {
      return fail(400, "VALIDATION_ERROR", "role is not a valid role code.");
    }

    const sortParam = url.searchParams.get("sort");
    const sort = SORT_KEYS.find((value) => value === sortParam);
    if (sortParam !== null && sort === undefined) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "sort must be one of identifier, status, name."
      );
    }

    const dirParam = url.searchParams.get("dir");
    if (dirParam !== null && dirParam !== "asc" && dirParam !== "desc") {
      return fail(400, "VALIDATION_ERROR", "dir must be asc or desc.");
    }

    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? undefined : Number(limitParam);
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > 100)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "limit must be an integer from 1 to 100."
      );
    }

    const cursorParam = url.searchParams.get("cursor");
    const cursor = cursorParam === null ? null : decodeIdCursor(cursorParam);
    if (cursorParam !== null && cursor === null) {
      return fail(400, "VALIDATION_ERROR", "cursor is not a valid cursor.");
    }

    // Names are `profile_identity` data, not "roles, permissions and decision
    // logs": the name branch of `q` and the `name` sort need the profile read
    // permission too, decided in this same transaction. Without it only the
    // exact-identifier match applies. (The item shape never carries the name.)
    const names = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      PROFILE_READ_GUARD
    );

    const page = await listTenantUsersPage(tx, tenantId, {
      includeNames: names.allowed,
      q: search.term,
      status,
      role: roleParam ?? undefined,
      sort,
      dir: dirParam ?? undefined,
      cursor,
      limit
    });

    return ok({
      // The documented item shape is unchanged: the display name is searchable
      // and shown on the admin screen, but not added to this frozen contract.
      items: page.items.map(({ displayName: _displayName, ...item }) => item),
      nextCursor: page.nextCursor,
      prevCursor: page.prevCursor
    });
  });
};
