import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { providerAppRefusal } from "../../../../../modules/channel-accounts/application/provider-app-access";
import { listProviderApps } from "../../../../../modules/channel-accounts/application/provider-app-directory";
import { CHANNEL_ACCOUNTS_GUARDS } from "../../../../../modules/channel-accounts/domain/channel-accounts-constants";

/**
 * `GET /api/v1/channel-accounts/provider-apps` (Issue #2358) — metadata of the
 * tenant's stored provider apps: provider, public app id, when and by whom. The
 * app secret is never selected, and the web role cannot read it (sql/1340).
 *
 * Guarded like the write (`provider_apps.configure`, MFA enrolment, a
 * tenant-wide caller, no support session and no machine credential), without a
 * step-up: nothing changes and nothing secret is returned. Like the removal, it
 * answers while CHANNEL_ACCOUNTS_ENABLED is off, so a tenant can find what it
 * may still take back.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CHANNEL_ACCOUNTS_GUARDS.manageProviderApps,
  handler: async (context) => {
    const refusal = await providerAppRefusal(context);

    if (refusal === "support_session") {
      return fail(
        403,
        "SUPPORT_SESSION_FORBIDDEN",
        "A support session cannot read a tenant's provider app."
      );
    }

    if (refusal !== null) return fail(403, "ACCESS_DENIED", "Access denied.");

    const items = await listProviderApps(context.tx, context.tenantId);

    return ok({
      items: items.map(({ updatedByName: _name, ...item }) => item)
    });
  }
});
