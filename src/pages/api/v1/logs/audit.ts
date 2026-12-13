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
  decodeDirectionalCursor,
  parseSearchTerm
} from "../../../../modules/_shared/keyset-search";
import {
  parseSearchTimeRange,
  searchTimeRangeMessage
} from "../../../../modules/_shared/search-window";
import { listAuditEventsPage } from "../../../../modules/logging/application/audit-log";

const SEVERITIES = ["info", "warning", "critical"] as const;

const READ_GUARD = {
  moduleKey: "logging",
  activityCode: "audit_trail",
  action: "read" as const
};

export const GET: APIRoute = async ({ request, cookies, url }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId)
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  if (!token) return fail(401, "AUTH_REQUIRED", "Authentication required.");

  const limitParam = url.searchParams.get("limit");
  const limit = limitParam ? Number(limitParam) : undefined;
  if (
    limitParam !== null &&
    (!Number.isFinite(limit) || (limit as number) < 1)
  ) {
    return fail(400, "VALIDATION_ERROR", "limit must be a positive number.");
  }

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

    // Issue #1727 — `q`, `severity` and `cursor` are validated AFTER the
    // authorization decision, so a caller who may not read the audit trail learns
    // nothing about this endpoint's query shape. A malformed cursor is a 400, not
    // "page 1": silently showing the newest page is how cursor bugs go unnoticed.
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

    // Issue #1966 — a text search reads every row of its time range, so it must
    // state where the range starts (`from`); `to` is optional. Without `q` both
    // are plain optional filters.
    const range = parseSearchTimeRange(
      url.searchParams.get("from"),
      url.searchParams.get("to"),
      search.term !== null
    );
    if (!range.ok) {
      return fail(
        400,
        "VALIDATION_ERROR",
        searchTimeRangeMessage(range.reason)
      );
    }

    const severityParam = url.searchParams.get("severity");
    const severity = SEVERITIES.find((value) => value === severityParam);
    if (severityParam !== null && severity === undefined) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "severity must be one of info, warning, critical."
      );
    }

    const cursorParam = url.searchParams.get("cursor");
    const cursor =
      cursorParam === null ? null : decodeDirectionalCursor(cursorParam);
    if (cursorParam !== null && cursor === null) {
      return fail(400, "VALIDATION_ERROR", "cursor is not a valid cursor.");
    }

    const page = await listAuditEventsPage(tx, tenantId, {
      resourceType: url.searchParams.get("resourceType") ?? undefined,
      severity,
      q: search.term,
      createdFrom: range.range.from,
      createdTo: range.range.to,
      cursor,
      limit
    });

    return ok({
      items: page.items.map((item) => ({
        ...item,
        createdAt: item.createdAt.toISOString()
      })),
      nextCursor: page.nextCursor,
      prevCursor: page.prevCursor
    });
  });
};
