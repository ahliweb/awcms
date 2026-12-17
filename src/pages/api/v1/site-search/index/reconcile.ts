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
import { reconcileTenantSearchIndex } from "../../../../../modules/site-search/application/search-index-engine";
import {
  SITE_SEARCH_INDEX_ACTIVITY_CODE,
  SITE_SEARCH_MODULE_KEY
} from "../../../../../modules/site-search/domain/site-search-permissions";

const RECONCILE_GUARD = {
  moduleKey: SITE_SEARCH_MODULE_KEY,
  activityCode: SITE_SEARCH_INDEX_ACTIVITY_CODE,
  action: "reconcile" as const
};
const IDEMPOTENCY_SCOPE = "site_search_index_reconcile";

/**
 * `POST /api/v1/site-search/index/reconcile` — run an idempotent index
 * reconciliation (upsert current public documents, remove stale ones so
 * archive/delete/unpublish never leaks; matches source counts/checksums).
 * Idempotency-keyed, audited, bounded, observable. Deliberately NOT a high-risk
 * action (see the `reconcile` comment on `AccessAction`), but still keyed and
 * audited like one. On `defineTenantRoute` since ADR-0193 step 4, with the
 * default write rate limit (it is bounded and not a full rebuild).
 */
export const POST = defineTenantRoute({
  workClass: "reporting",
  authorize: RECONCILE_GUARD,
  handler: async ({ tx, tenantId, auth, request, locals }) => {
    const idempotencyKey = request.headers.get("idempotency-key");
    const correlationId = locals.correlationId;
    const requestHash = computeRequestHash({ op: "site_search_reconcile" });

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

    const result = await reconcileTenantSearchIndex(
      tx,
      tenantId,
      getRegisteredSearchSources(),
      { trigger: "manual", triggeredBy: auth.context.tenantUserId }
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: SITE_SEARCH_MODULE_KEY,
      action: "site_search.index.reconcile",
      resourceType: "site_search_index_run",
      resourceId: result.runId,
      severity: "info",
      message: "Search index reconciled.",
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
