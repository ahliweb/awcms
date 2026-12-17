import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { purgeVisitorAnalyticsData } from "../../../../../modules/visitor-analytics/application/retention-purge";
import { resolveVisitorAnalyticsConfig } from "../../../../../modules/visitor-analytics/domain/visitor-analytics-config";
import { legalHoldGuardPortAdapter } from "../../../../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";

const PURGE_GUARD = {
  moduleKey: "visitor_analytics",
  activityCode: "retention",
  action: "purge" as const
};

const IDEMPOTENCY_SCOPE = "visitor_analytics_retention_purge";

/**
 * `POST /api/v1/analytics/retention/purge` — on-demand purge using the
 * module's retention config (VISITOR_ANALYTICS_EVENT_RETENTION_DAYS /
 * _RAW_DETAIL_RETENTION_DAYS / _ROLLUP_RETENTION_DAYS). Destructive,
 * high-risk mutation: requires `Idempotency-Key` and is audited `critical`.
 * See `application/retention-purge.ts` for the exact purge rules.
 *
 * ADR-0193 step 4: a `sensitive_write` (irreversible deletion, one bounded
 * pass per call). The `purge` action is outside the ADR-0092 write ceiling,
 * so a machine credential is refused as before.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  authorize: PURGE_GUARD,
  handler: async ({ tx, tenantId, auth, request, now, locals }) => {
    const idempotencyKey = request.headers.get("idempotency-key");
    const requestHash = computeRequestHash({ action: "retention_purge" });
    const correlationId = locals.correlationId;
    const config = resolveVisitorAnalyticsConfig();

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    const existingIdempotency = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existingIdempotency) {
      if (existingIdempotency.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }

      return jsonResponse(existingIdempotency.responseBody, {
        status: existingIdempotency.responseStatus
      });
    }

    // Finding C2 — ONE bounded pass, deliberately. The scheduled job loops until
    // a tenant is drained; an interactive request must not, because the size of
    // the work is unknown at the moment the caller presses the button and a
    // request that holds a purge of unbounded size open is the problem the
    // batching was added to remove. `hasMore` travels back in the response body
    // so the operator knows to run it again rather than assuming it finished.
    const result = await purgeVisitorAnalyticsData(
      tx,
      tenantId,
      config,
      now,
      legalHoldGuardPortAdapter
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "visitor_analytics",
      action: "retention_purged",
      resourceType: "visitor_analytics_data",
      resourceId: tenantId,
      severity: "critical",
      message: "Visitor analytics data purged past retention window.",
      attributes: result,
      correlationId
    });

    const successResponse = ok(result);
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
