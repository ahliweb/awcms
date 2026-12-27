import type { APIRoute } from "astro";

import { fail, ok } from "../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../lib/database/client";
import { log } from "../../../../lib/logging/logger";
import {
  withTenant,
  normalizeTenantId
} from "../../../../lib/database/tenant-context";
import { presentCredential } from "../../../../lib/auth/presented-credential";
import { hashSessionToken } from "../../../../lib/auth/session-token";
import {
  SESSION_COOKIE_NAME,
  TENANT_COOKIE_NAME
} from "../../../../lib/auth/ssr-session";
import {
  extractBearerToken,
  resolveActiveSession
} from "../../../../modules/identity-access/application/session-lookup";

export const POST: APIRoute = async ({ request, cookies }) => {
  const tenantId = normalizeTenantId(
    request.headers.get("x-awcms-tenant-id") ??
      cookies.get(TENANT_COOKIE_NAME)?.value ??
      null
  );

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  const token =
    extractBearerToken(request.headers.get("authorization")) ??
    cookies.get(SESSION_COOKIE_NAME)?.value ??
    null;

  if (!token || !presentCredential(token)) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();

  let response: Response;

  try {
    response = await withTenant(sql, tenantId, async (tx) => {
      const session = await resolveActiveSession(tx, tenantId, tokenHash, now);

      if (!session) {
        return fail(401, "AUTH_REQUIRED", "Session is invalid or expired.");
      }

      await tx`UPDATE awcms_sessions SET revoked_at = ${now} WHERE tenant_id = ${tenantId} AND id = ${session.id}`;

      return ok({ loggedOut: true });
    });
  } catch (error) {
    // Name only: a database error message can carry the values of a query.
    log("error", "auth.logout.failed", {
      moduleKey: "identity_access",
      tenantId,
      errorName: error instanceof Error ? error.name : typeof error
    });
    response = fail(500, "INTERNAL_ERROR", "The session was not ended.");
  }

  // Deliberately whatever the database answered: a person who signed out must
  // not stay signed in on this browser. The status still tells an API client
  // that the session was not ended on the server.
  cookies.delete(SESSION_COOKIE_NAME, { path: "/" });
  cookies.delete(TENANT_COOKIE_NAME, { path: "/" });

  return response;
};
