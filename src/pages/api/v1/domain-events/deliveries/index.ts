import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../../lib/database/client";
import { withTenant } from "../../../../../lib/database/tenant-context";
import { resolveAuthInputs } from "../../../../../modules/identity-access/application/access-guard";
import { authorizeOutboxReader } from "../../../../../modules/domain-event-runtime/application/confined-caller-guard";
import { hashSessionToken } from "../../../../../lib/auth/session-token";
import {
  decodeDirectionalCursor,
  parseSearchTerm
} from "../../../../../modules/_shared/keyset-search";
import { listDomainEventDeliveriesPage } from "../../../../../modules/domain-event-runtime/application/domain-event-directory";

const READ_GUARD = {
  moduleKey: "domain_event_runtime",
  activityCode: "deliveries",
  action: "read" as const
};

const VALID_STATUSES = new Set([
  "pending",
  "delivered",
  "dead_letter",
  "skipped"
]);

/** `GET /api/v1/domain-events/deliveries?status=&consumerName=&eventType=&q=&cursor=&limit=` — keyset page, newest first (max 200); `status=dead_letter` is the DLQ inspection view. `q` never searches error text or payload. */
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
    // ADR-0183 section 5 (Issue #1820 L6): the outbox is a tenant-wide operator
    // surface. The permission decision and the refusal of a confined caller are
    // one step, made before anything the caller named (an id, a filter, a
    // cursor, a limit, a body) is parsed or looked at.
    const gate = await authorizeOutboxReader(
      tx,
      tenantId,
      tokenHash,
      now,
      READ_GUARD
    );

    if (!gate.ok) {
      return gate.response;
    }

    // Issue #1727 — validated AFTER the authorization decision (see the
    // events list). So is `status` (review of PR #2119): a caller who may not
    // read, or who is confined, must not be able to tell a valid value from a
    // bogus one by a 400.
    const statusParam = url.searchParams.get("status") ?? undefined;

    if (statusParam && !VALID_STATUSES.has(statusParam)) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "status is not a recognized delivery status."
      );
    }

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
      cursorParam === null ? null : decodeDirectionalCursor(cursorParam);
    if (cursorParam !== null && cursor === null) {
      return fail(400, "VALIDATION_ERROR", "cursor is not a valid cursor.");
    }

    const page = await listDomainEventDeliveriesPage(tx, tenantId, {
      status: statusParam,
      consumerName: url.searchParams.get("consumerName") ?? undefined,
      eventType: url.searchParams.get("eventType") ?? undefined,
      q: search.term,
      cursor,
      limit
    });

    return ok({
      deliveries: page.items,
      nextCursor: page.nextCursor,
      prevCursor: page.prevCursor
    });
  });
};
