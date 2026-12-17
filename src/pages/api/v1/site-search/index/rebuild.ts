import { getRegisteredSearchSources } from "../../../../../modules/site-search/presentation/search-sources";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { rebuildTenantSearchIndex } from "../../../../../modules/site-search/application/search-index-engine";
import {
  SITE_SEARCH_INDEX_ACTIVITY_CODE,
  SITE_SEARCH_MODULE_KEY
} from "../../../../../modules/site-search/domain/site-search-permissions";

const REBUILD_GUARD = {
  moduleKey: SITE_SEARCH_MODULE_KEY,
  activityCode: SITE_SEARCH_INDEX_ACTIVITY_CODE,
  action: "rebuild" as const
};
const IDEMPOTENCY_SCOPE = "site_search_index_rebuild";

/**
 * `POST /api/v1/site-search/index/rebuild` — force a full, idempotent rebuild of
 * this tenant's search index (delete + re-extract every document). High-risk,
 * idempotency-keyed, audited, bounded (per-tenant content is bounded), observable
 * (returns the run summary + records a run ledger row).
 *
 * ADR-0193 step 4: a `costly_write` (it starts a build) on `defineTenantRoute`,
 * so it carries the strict class budget and fails closed when the shared
 * limiter is down.
 */
export const POST = defineTenantRoute({
  workClass: "reporting",
  rateLimit: { class: "costly_write" },
  authorize: REBUILD_GUARD,
  handler: async ({ tx, tenantId, auth, request, locals }) => {
    const idempotencyKey = request.headers.get("idempotency-key");
    const correlationId = locals.correlationId;
    const requestHash = computeRequestHash({ op: "site_search_rebuild" });

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existing.responseBody, {
        status: existing.responseStatus
      });
    }

    const result = await rebuildTenantSearchIndex(
      tx,
      tenantId,
      getRegisteredSearchSources(),
      { trigger: "manual", triggeredBy: auth.context.tenantUserId }
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: SITE_SEARCH_MODULE_KEY,
      action: "site_search.index.rebuild",
      resourceType: "site_search_index_run",
      resourceId: result.runId,
      severity: "info",
      message: "Search index rebuilt.",
      attributes: {
        status: result.status,
        totalIndexed: result.totalIndexed,
        totalRemoved: result.totalRemoved,
        failureCount: result.failureCount
      },
      correlationId
    });

    const successResponse = ok({
      runId: result.runId,
      runType: result.runType,
      status: result.status,
      totalIndexed: result.totalIndexed,
      totalRemoved: result.totalRemoved,
      failureCount: result.failureCount,
      results: result.results
    });
    const successBody = await successResponse.clone().json();
    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );
    return successResponse;
  }
});
