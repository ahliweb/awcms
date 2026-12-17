import type { APIRoute } from "astro";

import { created, fail, ok } from "../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../lib/database/client";
import { withTenant } from "../../../../lib/database/tenant-context";
import { hashSessionToken } from "../../../../lib/auth/session-token";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../modules/identity-access/application/access-guard";
import {
  decodeNameCursor,
  parseSearchTerm
} from "../../../../modules/_shared/keyset-search";
import { listRolesPage } from "../../../../modules/identity-access/application/access-directory";
import {
  createRole,
  DuplicateRoleCodeError
} from "../../../../modules/identity-access/application/role-admin";
import { validateCreateRoleInput } from "../../../../modules/identity-access/domain/role-admin-validation";

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "read" as const
};
// Role CRUD + role↔permission management all authorize on `configure`
// ("Manage roles and role permissions") — the catalogued, owner-granted,
// HIGH_RISK action. See role-admin.ts for why finer create/update/delete keys
// are not used.
const CONFIGURE_GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "configure" as const
};

/**
 * `GET /api/v1/roles` — the tenant's (non-deleted) roles with a permission
 * count (Issue #166). Read-only. Gated on `identity_access.access_control.read`.
 * Keyset page ordered by `roleCode` (Issue #1727): `q` (substring of code or
 * name), `cursor`, `limit` (1 to 100); the response carries `nextCursor` and
 * `prevCursor`.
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

    // Issue #1727 — `q`, `cursor` and `limit` are validated AFTER the
    // authorization decision, so a caller who may not read roles learns nothing
    // about this endpoint's query shape. A malformed cursor is a 400, never
    // "page 1".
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
    const cursor = cursorParam === null ? null : decodeNameCursor(cursorParam);
    if (cursorParam !== null && cursor === null) {
      return fail(400, "VALIDATION_ERROR", "cursor is not a valid cursor.");
    }

    const page = await listRolesPage(tx, tenantId, {
      q: search.term,
      cursor,
      limit,
      // ADR-0191: each item carries `assignable`, computed for THIS caller.
      actorTenantUserId: auth.context.tenantUserId
    });
    return ok({
      items: page.items,
      nextCursor: page.nextCursor,
      prevCursor: page.prevCursor
    });
  });
};

/**
 * `POST /api/v1/roles` — create a custom role (`role_code`, `role_name`) for the
 * tenant (Issue #171). HIGH-RISK: gated on `identity_access.access_control.
 * configure`, audited by `createRole`. A duplicate live `role_code` is 409.
 */
export const POST: APIRoute = async ({ request, cookies, locals }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId)
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  if (!token) return fail(401, "AUTH_REQUIRED", "Authentication required.");

  const bodyRead = await readJsonBody(request);
  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

  const validation = validateCreateRoleInput(bodyRead.value);
  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const correlationId = locals.correlationId;

  return withTenant(sql, tenantId, async (tx) => {
    const auth = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      CONFIGURE_GUARD
    );
    if (!auth.allowed) return auth.denied;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Role creation input is invalid.",
        {},
        validation.errors
      );
    }

    try {
      const role = await createRole(
        tx,
        tenantId,
        auth.context.tenantUserId,
        validation.value,
        correlationId
      );
      return created(role);
    } catch (error) {
      // tx-swallow-ok: The savepoint-guarded write (Issue #1099) rolled the
      // failed statement back to its savepoint, so the transaction is valid
      // and the commit succeeds.
      // Caught INSIDE `withTenant`: `DuplicateRoleCodeError` follows a unique
      // violation that `createRole` ran in a SAVEPOINT, so the transaction is
      // still valid and the 409 commits normally — and, being no longer a
      // `Bun.SQL.PostgresError`, it must not reach the shared DB circuit breaker
      // as a server fault.
      if (error instanceof DuplicateRoleCodeError) {
        return fail(409, "ROLE_CODE_ALREADY_EXISTS", error.message);
      }
      throw error;
    }
  });
};
