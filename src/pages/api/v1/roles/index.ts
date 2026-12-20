import { created, fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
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
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, auth, url }) => {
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
  }
});

type CreatePrepared = {
  validation: ReturnType<typeof validateCreateRoleInput>;
};

/**
 * `POST /api/v1/roles` — create a custom role (`role_code`, `role_name`) for the
 * tenant (Issue #171). HIGH-RISK: gated on `identity_access.access_control.
 * configure`, audited by `createRole`. A duplicate live `role_code` is 409.
 *
 * ADR-0193 step 4: default `write` class (a new role holds no permission until
 * one is granted, which is its own `sensitive_write` route). The route
 * administers access, so it refuses every machine credential.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateCreateRoleInput(bodyRead.value) };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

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
      // Caught INSIDE the transaction: `DuplicateRoleCodeError` follows a unique
      // violation that `createRole` ran in a SAVEPOINT, so the transaction is
      // still valid and the 409 commits normally — and, being no longer a
      // `Bun.SQL.PostgresError`, it must not reach the shared DB circuit breaker
      // as a server fault.
      if (error instanceof DuplicateRoleCodeError) {
        return fail(409, "ROLE_CODE_ALREADY_EXISTS", error.message);
      }
      throw error;
    }
  }
});
