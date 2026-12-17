import { fail, ok } from "../../../../modules/_shared/api-response";
import { refuseMachineCredential } from "../../../../modules/_shared/machine-credential-refusal";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  fetchModuleSettingsView,
  updateModuleSettings
} from "../../../../modules/module-management/application/module-settings";
import { validateModuleSettingsPatch } from "../../../../modules/module-management/domain/module-settings";

const MODULE_KEY = "visitor_analytics";

const READ_GUARD = {
  moduleKey: MODULE_KEY,
  activityCode: "settings",
  action: "read" as const
};

const UPDATE_GUARD = {
  moduleKey: MODULE_KEY,
  activityCode: "settings",
  action: "update" as const
};

/**
 * `GET /api/v1/analytics/settings` — a thin,
 * `visitor_analytics`-permission-gated wrapper around Module Management's
 * generic per-tenant settings storage (`awcms_module_settings`), reusing its
 * storage/validation rather than inventing a second mechanism. Distinct from
 * the generic `GET /api/v1/tenant/modules/{moduleKey}/settings` (which
 * requires `module_management.settings.read`) — this endpoint requires the
 * module's own already-seeded `visitor_analytics.settings.read`/`.update`
 * (migration 049) instead.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const view = await fetchModuleSettingsView(tx, tenantId, MODULE_KEY);

    if (!view) {
      return fail(404, "RESOURCE_NOT_FOUND", "Module is not registered.");
    }

    return ok(view);
  }
});

type PatchPrepared = {
  validation: ReturnType<typeof validateModuleSettingsPatch>;
};

/**
 * `PATCH /api/v1/analytics/settings` — shallow JSON-merge patch, same
 * semantics as the generic module-settings endpoint.
 * `validateModuleSettingsPatch` rejects any secret-shaped key or value
 * before this ever reaches storage. Audited (`settings_updated`, diff of
 * changed key *names* only, never values).
 *
 * ADR-0193 step 4: default `write` class. A machine credential is refused
 * explicitly (main passed no client address, so every write-class credential
 * was refused; the factory passes it). Input validation is held until after
 * the permission check.
 */
export const PATCH = defineTenantRoute<PatchPrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateModuleSettingsPatch(bodyRead.value) };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const refused = refuseMachineCredential(auth);

    if (refused) return refused;

    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(400, validation.code, validation.message);
    }

    const result = await updateModuleSettings(
      tx,
      tenantId,
      MODULE_KEY,
      validation.value,
      auth.context.tenantUserId
    );

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Module is not registered.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: MODULE_KEY,
      action: "settings_updated",
      resourceType: "module_settings",
      resourceId: MODULE_KEY,
      severity: "info",
      message: "Visitor analytics settings updated.",
      attributes: { diff: result.diff },
      correlationId
    });

    return ok(result.view);
  }
});
