import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../modules/_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../modules/_shared/idempotency";
import { refuseMachineCredential } from "../../../../modules/_shared/machine-credential-refusal";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  fetchSiteSearchSettings,
  updateSiteSearchSettings
} from "../../../../modules/site-search/application/search-settings-directory";
import { validateSiteSearchSettings } from "../../../../modules/site-search/domain/search-settings";
import {
  SITE_SEARCH_MODULE_KEY,
  SITE_SEARCH_SETTINGS_ACTIVITY_CODE
} from "../../../../modules/site-search/domain/site-search-permissions";

const READ_GUARD = {
  moduleKey: SITE_SEARCH_MODULE_KEY,
  activityCode: SITE_SEARCH_SETTINGS_ACTIVITY_CODE,
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: SITE_SEARCH_MODULE_KEY,
  activityCode: SITE_SEARCH_SETTINGS_ACTIVITY_CODE,
  action: "update" as const
};
const IDEMPOTENCY_SCOPE = "site_search_settings_update";

/** `GET /api/v1/site-search/settings` — read this tenant's search config. */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) =>
    ok(await fetchSiteSearchSettings(tx, tenantId))
});

type SettingsPrepared = { value: unknown };

/**
 * `PUT /api/v1/site-search/settings` — update this tenant's search config
 * (idempotency-keyed, audited). On `defineTenantRoute` since ADR-0193 step 4
 * (default write rate limit).
 */
export const PUT = defineTenantRoute<SettingsPrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { value: bodyRead.value };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, request, locals }) => {
    // Main passed no client address here, so a write-class machine credential
    // was refused; the factory passes it, so the refusal is explicit (ADR-0193
    // step 4, wave 2 audit).
    const refused = refuseMachineCredential(auth);

    if (refused) return refused;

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

    const current = await fetchSiteSearchSettings(tx, tenantId);
    const validation = validateSiteSearchSettings(prepared.value, current);
    if (!validation.ok) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Search settings are invalid.",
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

    const saved = await updateSiteSearchSettings(
      tx,
      tenantId,
      auth.context.tenantUserId,
      next,
      async (auditTx, detail) => {
        await recordAuditEvent(auditTx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: SITE_SEARCH_MODULE_KEY,
          action: "site_search.settings.update",
          resourceType: "site_search_settings",
          resourceId: tenantId,
          severity: "info",
          message: "Tenant search configuration updated.",
          attributes: {
            enabledChanged: detail.previous.enabled !== detail.next.enabled,
            analyticsChanged:
              detail.previous.analyticsEnabled !== detail.next.analyticsEnabled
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
