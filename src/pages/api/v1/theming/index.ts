import { ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  fetchDraftVersion,
  fetchThemeTenantState,
  listPublishedVersions
} from "../../../../modules/theming/application/theme-config-directory";
import { listThemeDescriptors } from "../../../../modules/theming/theme-registry";
import {
  THEMING_CONFIG_ACTIVITY_CODE,
  THEMING_MODULE_KEY
} from "../../../../modules/theming/domain/theme-permissions";

/**
 * `GET /api/v1/theming` (Issue #269, ADR-0029 §4) — everything the theming admin
 * surface needs to render the selection/editor/history view for this tenant: the
 * available (build-time, reviewed) theme descriptors, the tenant's active theme
 * pointer, its current draft config (if any), and its published version history.
 * ABAC-gated (`theming.config.read`) and tenant-scoped (`withTenant` + RLS).
 */
const READ_GUARD = {
  moduleKey: THEMING_MODULE_KEY,
  activityCode: THEMING_CONFIG_ACTIVITY_CODE,
  action: "read" as const
};

export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    // Sequential: `tx` is one reserved connection (the factory's contract).
    const state = await fetchThemeTenantState(tx, tenantId);
    const draft = await fetchDraftVersion(tx, tenantId);
    const versions = await listPublishedVersions(tx, tenantId, 50);

    return ok({
      themes: listThemeDescriptors(),
      state,
      draft: draft
        ? {
            versionId: draft.id,
            themeKey: draft.themeKey,
            config: draft.config,
            configHash: draft.configHash
          }
        : null,
      // Shape MUST match the shared OpenAPI `ThemeVersion` schema
      // (openapi/modules/theming.openapi.yaml) that publish/rollback also
      // return — `versionId` (not `id`), and no `themeVersion` field. The
      // deferred rollback UI keys off `versions[].versionId`.
      versions: versions.map((v) => ({
        versionId: v.id,
        themeKey: v.themeKey,
        versionNumber: v.versionNumber,
        configHash: v.configHash,
        publishedAt: v.publishedAt
      }))
    });
  }
});
