import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { refuseMachineCredential } from "../../../../../../modules/_shared/machine-credential-refusal";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import {
  fetchModuleSettingsView,
  updateModuleSettings
} from "../../../../../../modules/module-management/application/module-settings";
import { validateModuleSettingsPatch } from "../../../../../../modules/module-management/domain/module-settings";

const READ_GUARD = {
  moduleKey: "module_management",
  activityCode: "settings",
  action: "read" as const
};

const UPDATE_GUARD = {
  moduleKey: "module_management",
  activityCode: "settings",
  action: "update" as const
};

/**
 * `GET /api/v1/tenant/modules/{moduleKey}/settings` — effective settings =
 * the module's own code-declared defaults with the tenant's stored override
 * applied on top. A module with no override row yet still returns a view
 * (defaults-only `effective`), not a `404` — only an unknown `moduleKey` (no
 * such registered descriptor) is `404`.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, params }) => {
    const moduleKey = params.moduleKey;

    if (!moduleKey) {
      return fail(400, "VALIDATION_ERROR", "Module key is required.");
    }

    const view = await fetchModuleSettingsView(tx, tenantId, moduleKey);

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
 * `PATCH /api/v1/tenant/modules/{moduleKey}/settings` — merges the body into
 * the tenant's existing settings override (shallow, top-level — omitted keys
 * are left untouched, present keys are replaced wholesale). Rejects
 * (`400 SETTINGS_SENSITIVE_KEY_REJECTED`) any secret-shaped key anywhere in
 * the body, and (`400 SETTINGS_SECRET_SHAPED_VALUE_REJECTED`) any
 * secret-shaped *value* anywhere in the body regardless of its key's own
 * name: real provider secrets belong in environment variables/a secret
 * manager, never a tenant-writable, admin-readable settings row. Audited with
 * safe diff metadata (changed key *names* only, never values).
 *
 * ADR-0193 step 4: default `write` class. The route configures any module of
 * the tenant, and main passed no client address, so every write-class machine
 * credential was refused; the factory passes it, so the refusal is kept
 * explicitly. Input validation is held until after the permission check.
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
  handler: async ({ tx, tenantId, auth, prepared, params, locals }) => {
    const refused = refuseMachineCredential(auth);

    if (refused) return refused;

    const moduleKey = params.moduleKey;
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!moduleKey) {
      return fail(400, "VALIDATION_ERROR", "Module key is required.");
    }

    if (!validation.valid) {
      return fail(400, validation.code, validation.message);
    }

    const result = await updateModuleSettings(
      tx,
      tenantId,
      moduleKey,
      validation.value,
      auth.context.tenantUserId
    );

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Module is not registered.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "module_management",
      action: "settings_updated",
      resourceType: "module_settings",
      resourceId: moduleKey,
      severity: "info",
      message: `Module settings updated for ${moduleKey}.`,
      attributes: { diff: result.diff },
      correlationId
    });

    return ok(result.view);
  }
});
