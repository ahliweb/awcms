import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../modules/_shared/api-response";
import { enqueueModuleContentPurge } from "../../../../lib/edge-cache/content-purge";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../modules/_shared/idempotency";
import { validateSeoTenantSettings } from "../../../../modules/seo-distribution/domain/seo-config";
import {
  fetchSeoTenantSettings,
  updateSeoTenantSettings
} from "../../../../modules/seo-distribution/application/seo-config-directory";
import {
  SEO_CONFIG_ACTIVITY_CODE,
  SEO_MODULE_KEY
} from "../../../../modules/seo-distribution/domain/seo-permissions";

/**
 * `GET`/`PUT /api/v1/seo/config` (ADR-0038 §4/§9) — this tenant's SEO
 * defaults (site identity, default social image, Twitter handle, Organization
 * identity, and the tenant-wide `noindex` switch) that the central renderer
 * applies UNDERNEATH resource-level facts.
 *
 * `PUT` is high-risk: it rewrites the public metadata/indexability surface, so it
 * requires an `Idempotency-Key` (safe double-submit) and is audited on every
 * write (`updateSeoTenantSettings`'s injected audit hook). Both verbs are
 * ABAC-gated (`seo_distribution.config.read` / `.update`) and tenant-scoped
 * (`withTenant` + RLS FORCE on `awcms_seo_tenant_settings`), so tenant A
 * can never read or change tenant B's config.
 */

const READ_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_CONFIG_ACTIVITY_CODE,
  action: "read" as const
};

const UPDATE_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_CONFIG_ACTIVITY_CODE,
  action: "update" as const
};

const IDEMPOTENCY_SCOPE = "seo_distribution_config_update";

type ConfigPrepared = {
  validation: ReturnType<typeof validateSeoTenantSettings>;
};

export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const settings = await fetchSeoTenantSettings(tx, tenantId);
    return ok(settings);
  }
});

export const PUT = defineTenantRoute<ConfigPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: UPDATE_GUARD,
  // Read and validated before the transaction opens, so a slow client holds no
  // connection. The factory holds a refusal until after the permission answer.
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateSeoTenantSettings(bodyRead.value) };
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
        "SEO settings are invalid.",
        {},
        validation.errors
      );
    }

    const next = validation.value;
    const requestHash = computeRequestHash(next);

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

    const saved = await updateSeoTenantSettings(
      tx,
      tenantId,
      auth.context.tenantUserId,
      next,
      async (auditTx, detail) => {
        await recordAuditEvent(auditTx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: SEO_MODULE_KEY,
          action: "seo_distribution.config.update",
          resourceType: "seo_tenant_settings",
          resourceId: tenantId,
          severity: "info",
          message: "Tenant SEO defaults updated.",
          attributes: {
            defaultRobotsNoindexChanged:
              detail.previous.defaultRobotsNoindex !==
              detail.next.defaultRobotsNoindex,
            defaultRobotsNoindex: detail.next.defaultRobotsNoindex
          },
          correlationId
        });
      }
    );

    // In the SAME transaction as the write (ADR-0042 §9): this config shapes
    // every discovery body — the tenant-wide `noindex` switch alone rewrites
    // `/robots.txt` and can withdraw the sitemap — so a committed change that
    // did not enqueue its purge would leave the old crawl policy being served
    // to crawlers until TTL, which is the one staleness here with a lasting
    // consequence.
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      SEO_MODULE_KEY,
      "seo_distribution.config.update"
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
