import {
  fail,
  jsonResponse,
  ok
} from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { enqueueModuleContentPurge } from "../../../../lib/edge-cache/content-purge";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../modules/_shared/idempotency";
import { retireActiveTheme } from "../../../../modules/theming/application/theme-service";
import {
  THEMING_MODULE_KEY,
  THEMING_VERSION_ACTIVITY_CODE
} from "../../../../modules/theming/domain/theme-permissions";

/**
 * `POST /api/v1/theming/retire` (Issue #269, ADR-0029 §4/§8) — retire the active
 * theme: clear the active pointer so the site falls back to the default theme.
 * Published versions stay intact (history/rollback). High-risk (changes the live
 * look) → requires an `Idempotency-Key`, ABAC-gated (`theming.version.archive`),
 * tenant-scoped, audited.
 */
const ARCHIVE_GUARD = {
  moduleKey: THEMING_MODULE_KEY,
  activityCode: THEMING_VERSION_ACTIVITY_CODE,
  action: "archive" as const
};

const IDEMPOTENCY_SCOPE = "theming_version_retire";

export const POST = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: ARCHIVE_GUARD,
  handler: async ({ tx, tenantId, auth, request, locals }) => {
    const idempotencyKey = request.headers.get("idempotency-key");
    const requestHash = computeRequestHash({ op: "retire" });
    const correlationId = locals.correlationId;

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

    const result = await retireActiveTheme(
      tx,
      tenantId,
      auth.context.tenantUserId,
      async (auditTx, detail) => {
        await recordAuditEvent(auditTx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: THEMING_MODULE_KEY,
          action: detail.action,
          resourceType: detail.resourceType,
          resourceId: detail.resourceId,
          severity: "info",
          message:
            "Active theme retired (site falls back to the default theme).",
          attributes: detail.attributes,
          correlationId
        });
      }
    );

    // ADR-0042: same transaction as the change, so the invalidation cannot be
    // lost to a rollback. `theming` owns the `theming-tokens` surface
    // (`/theming/{tenantCode}/tokens.css`), so this ban actually matches
    // cached objects. No-op when the edge cache is disabled.
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      THEMING_MODULE_KEY,
      "theming.version.retired"
    );

    const response = ok({ previousThemeKey: result.previousThemeKey });
    const body = await response.clone().json();
    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      body
    );
    return response;
  }
});
