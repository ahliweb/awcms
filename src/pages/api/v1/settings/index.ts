import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  fetchTenantSettings,
  updateTenantSettings
} from "../../../../modules/tenant-admin/application/tenant-settings-directory";
import { validateUpdateTenantSettingsInput } from "../../../../modules/tenant-admin/domain/settings-validation";

const READ_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "tenant_settings",
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "tenant_settings",
  action: "update" as const
};

export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const settings = await fetchTenantSettings(tx, tenantId);

    if (!settings) return fail(404, "RESOURCE_NOT_FOUND", "Tenant not found.");

    return ok(settings);
  }
});

type PatchPrepared = { body: unknown };

/**
 * `PATCH /api/v1/settings` — update this tenant's settings.
 *
 * ADR-0193 step 4: default `write` class. The route configures the tenant, and
 * main passed no client address, so every write-class machine credential was
 * refused; the factory passes it, so the refusal is kept explicitly.
 */
export const PATCH = defineTenantRoute<PatchPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { body: bodyRead.value };
  },
  authorize: UPDATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared }) => {
    // Validated here and not in `prepare`: the stored time zone is accepted as
    // it is, so it has to be read first.
    const current = await fetchTenantSettings(tx, tenantId);
    const validation = validateUpdateTenantSettingsInput(
      prepared.body,
      current?.timezone
    );

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Settings update is invalid.",
        {},
        validation.errors
      );
    }

    const settings = await updateTenantSettings(
      tx,
      tenantId,
      auth.context.tenantUserId,
      validation.value
    );

    if (!settings) return fail(404, "RESOURCE_NOT_FOUND", "Tenant not found.");

    return ok(settings);
  }
});
