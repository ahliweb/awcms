import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { ok } from "../../../../../modules/_shared/api-response";
import { listNotFoundObservations } from "../../../../../modules/seo-distribution/application/not-found-directory";
import {
  SEO_MODULE_KEY,
  SEO_NOT_FOUND_ACTIVITY_CODE
} from "../../../../../modules/seo-distribution/domain/seo-permissions";

/**
 * `GET /api/v1/seo/not-found` (ADR-0039) — the privacy-minimized 404/broken-link
 * governance dashboard: top observations by hit count (sanitized path + bare
 * referrer domain only — never full URLs/queries/secrets). `?unresolvedOnly=true`
 * filters to open items. ABAC `seo_distribution.not_found.read`.
 */

const READ_GUARD = {
  moduleKey: SEO_MODULE_KEY,
  activityCode: SEO_NOT_FOUND_ACTIVITY_CODE,
  action: "read" as const
};

export const GET = defineTenantRoute<{ unresolvedOnly: boolean }>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ url }) => ({
    unresolvedOnly: url.searchParams.get("unresolvedOnly") === "true"
  }),
  handler: async ({ tx, tenantId, prepared }) => {
    const { unresolvedOnly } = prepared;
    const observations = await listNotFoundObservations(tx, tenantId, {
      unresolvedOnly
    });
    return ok({ observations });
  }
});
