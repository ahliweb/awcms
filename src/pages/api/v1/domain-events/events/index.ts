import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../../lib/database/client";
import { withTenant } from "../../../../../lib/database/tenant-context";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../../modules/identity-access/application/access-guard";
import { refuseConfinedCaller } from "../../../../../modules/domain-event-runtime/application/confined-caller-guard";
import { hashSessionToken } from "../../../../../lib/auth/session-token";
import {
  decodeSequenceCursor,
  parseSearchTerm
} from "../../../../../modules/_shared/keyset-search";
import {
  parseSearchTimeRange,
  searchTimeRangeMessage
} from "../../../../../modules/_shared/search-window";
import { listDomainEventsPage } from "../../../../../modules/domain-event-runtime/application/domain-event-directory";

const READ_GUARD = {
  moduleKey: "domain_event_runtime",
  activityCode: "events",
  action: "read" as const
};

/** `GET /api/v1/domain-events/events?eventType=&aggregateType=&aggregateId=&q=&from=&to=&cursor=&limit=` — keyset page by `event_sequence` (max 200), redacted payload projections only. `q` never searches the payload, and a `q` requires `from` (a lower bound on `recorded_at`, Issue #1966). */
export const GET: APIRoute = async ({ request, cookies, url }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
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

    if (!auth.allowed) {
      return auth.denied;
    }

    // ADR-0183 section 5 (Issue #1820 L6): the outbox is a tenant-wide operator
    // surface. Decided before anything the caller named is looked at.
    const confined = await refuseConfinedCaller(
      tx,
      tenantId,
      tokenHash,
      now,
      auth,
      READ_GUARD
    );

    if (confined) {
      return confined;
    }

    // Issue #1727 — `q`, `cursor` and `limit` are validated AFTER the
    // authorization decision, so a caller who may not read events learns
    // nothing about this endpoint's query shape. A malformed cursor is a 400,
    // never "page 1".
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

    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? undefined : Number(limitParam);
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > 200)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "limit must be an integer from 1 to 200."
      );
    }

    const cursorParam = url.searchParams.get("cursor");
    const cursor =
      cursorParam === null ? null : decodeSequenceCursor(cursorParam);
    if (cursorParam !== null && cursor === null) {
      return fail(400, "VALIDATION_ERROR", "cursor is not a valid cursor.");
    }

    const page = await listDomainEventsPage(tx, tenantId, {
      eventType: url.searchParams.get("eventType") ?? undefined,
      aggregateType: url.searchParams.get("aggregateType") ?? undefined,
      aggregateId: url.searchParams.get("aggregateId") ?? undefined,
      q: search.term,
      recordedFrom: range.range.from,
      recordedTo: range.range.to,
      cursor,
      limit
    });

    return ok({
      events: page.items,
      nextCursor: page.nextCursor,
      prevCursor: page.prevCursor
    });
  });
};
