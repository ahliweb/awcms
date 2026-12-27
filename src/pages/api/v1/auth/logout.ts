import type { APIRoute } from "astro";

import { applyAfterCommit } from "../../../../lib/auth/after-commit";
import { fail, ok } from "../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../lib/database/client";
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

  const afterCommit: Array<() => void> = [];

  const response = await withTenant(sql, tenantId, async (tx) => {
    const session = await resolveActiveSession(tx, tenantId, tokenHash, now);

    if (!session) {
      return fail(401, "AUTH_REQUIRED", "Session is invalid or expired.");
    }

    await tx`UPDATE awcms_sessions SET revoked_at = ${now} WHERE tenant_id = ${tenantId} AND id = ${session.id}`;

    afterCommit.push(() => {
      cookies.delete(SESSION_COOKIE_NAME, { path: "/" });
      cookies.delete(TENANT_COOKIE_NAME, { path: "/" });
    });

    return ok({ loggedOut: true });
  });

  return applyAfterCommit(response, afterCommit);
};
