import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import {
  fetchRedirectSettings,
  updateRedirectSettings
} from "../../../../../modules/seo-distribution/application/redirect-settings-directory";
import { validateRedirectSettings } from "../../../../../modules/seo-distribution/domain/redirect-settings";
import {
  SEO_MODULE_KEY,
  SEO_REDIRECT_ACTIVITY_CODE
} from "../../../../../modules/seo-distribution/domain/seo-permissions";

/**
 * `GET`/`PUT /api/v1/seo/redirects/settings` (ADR-0039) — this tenant's redirect
 * governance policy: the legacy-blog auto-redirect toggle (INERT in awcms) and the
 * default URL-change auto-capture policy. `PUT` is high-risk (the legacy-blog toggle
 * changes public routing), so it requires an `Idempotency-Key` and is audited. ABAC:
 * `redirect.read` / `redirect.update`.
 */

const READ_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_REDIRECT_ACTIVITY_CODE,
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_REDIRECT_ACTIVITY_CODE,
  action: "update" as const
};
const IDEMPOTENCY_SCOPE = "seo_distribution_redirect_settings_update";

type SettingsPrepared = {
  validation: ReturnType<typeof validateRedirectSettings>;
};

export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    return ok(await fetchRedirectSettings(tx, tenantId));
  }
});

export const PUT = defineTenantRoute<SettingsPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: UPDATE_GUARD,
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateRedirectSettings(bodyRead.value) };
  },
  handler: async ({ tx, tenantId, auth, prepared, request, locals }) => {
    const { validation } = prepared;
    const idempotencyKey = request.headers.get("idempotency-key");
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

    if (!validation.ok) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Redirect settings are invalid.",
        {},
        validation.errors
      );
    }

    const next = validation.value;
    const requestHash = computeRequestHash(next);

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

    const saved = await updateRedirectSettings(
      tx,
      tenantId,
      auth.context.tenantUserId,
      next,
      async (auditTx, detail) => {
        await recordAuditEvent(auditTx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: SEO_MODULE_KEY,
          action: "seo_distribution.redirect.settings_updated",
          resourceType: "seo_redirect_settings",
          resourceId: tenantId,
          severity: "info",
          message: "Redirect governance policy updated.",
          attributes: {
            legacyBlogRedirectEnabledChanged:
              detail.previous.legacyBlogRedirectEnabled !==
              detail.next.legacyBlogRedirectEnabled,
            legacyBlogRedirectEnabled: detail.next.legacyBlogRedirectEnabled,
            urlChangeAutoPolicy: detail.next.urlChangeAutoPolicy
          },
          correlationId
        });
      }
    );

    const successResponse = ok(saved);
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
