import { enqueueModuleContentPurge } from "../../../../../lib/edge-cache/content-purge";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import {
  createAdPlacement,
  listAdPlacements
} from "../../../../../modules/blog-content/application/ad-placement-directory";
import {
  validateAdPlacementMediaReference,
  validateAdPlacementTargetReference
} from "../../../../../modules/blog-content/application/ad-placement-reference-validation";
import { validateCreateAdPlacementInput } from "../../../../../modules/blog-content/domain/ad-placement-policy";

const READ_GUARD = {
  moduleKey: "blog_content",
  activityCode: "ad_placements",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "ad_placements",
  action: "configure" as const
};

/** `GET /api/v1/news-portal/ad-placements` (Issue #638) — list this tenant's non-deleted ad placements (admin view: includes inactive/out-of-schedule rows). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const placements = await listAdPlacements(tx, tenantId);

    return ok({ placements });
  }
});

type CreatePrepared = {
  validation: ReturnType<typeof validateCreateAdPlacementInput>;
};

/**
 * `POST /api/v1/news-portal/ad-placements` (Issue #638) — create an ad
 * placement. `mediaObjectId` is validated for shape (domain layer) then for
 * existence/tenant-ownership/verified-status/allowed-mime-type
 * (`validateAdPlacementMediaReference`) before the row is written — a
 * request that fails either never creates a partially-written row. Not
 * idempotent (same low-risk admin-config-mutation class as
 * `homepage-section-directory.ts`'s `createHomepageSection`/
 * `ads-directory.ts`'s `createAd` — neither requires an Idempotency-Key).
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<Record<string, unknown>>(
      request,
      "default"
    );

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateCreateAdPlacementInput(bodyRead.value) };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Ad placement is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const referenceValidation = await validateAdPlacementMediaReference(
      tx,
      tenantId,
      input.mediaObjectId,
      input.placementKey
    );

    if (!referenceValidation.valid) {
      return fail(
        422,
        "AD_PLACEMENT_REFERENCE_INVALID",
        "Ad placement references an invalid or inaccessible media object.",
        {},
        referenceValidation.errors
      );
    }

    const targetValidation = await validateAdPlacementTargetReference(
      tx,
      tenantId,
      input.targetType,
      input.targetId
    );

    if (!targetValidation.valid) {
      return fail(
        422,
        "AD_PLACEMENT_TARGET_INVALID",
        "Ad placement targets a resource that does not exist in this tenant.",
        {},
        targetValidation.errors
      );
    }

    const placement = await createAdPlacement(
      tx,
      tenantId,
      auth.context.tenantUserId,
      input,
      correlationId
    );

    log("info", "news-portal.ad_placement.created", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      adPlacementId: placement.id
    });

    // ADR-0042 §Rule 21 (Issue #628) — since Issue #621 ad slots render on five
    // public routes. A booked placement that does not appear until TTL is
    // impressions an advertiser paid for and did not get.
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      "blog_content",
      "news_portal.ad_placement.created"
    );

    return ok(placement);
  }
});
