/**
 * Who may see and change the provider app of a tenant (Issue #2358), after the
 * chokepoint has allowed `channel_accounts.provider_apps.configure`. One rule
 * for the three routes and the admin screen, so the screen can never offer what
 * an endpoint refuses.
 *
 * The app of a tenant is entered by the tenant's own people, so a support
 * session is refused whatever role it was given. It is also tenant-wide state:
 * the permission must come from a tenant-wide grant and the caller must not be
 * confined to business scopes.
 */
import { holdsTenantWidePermissionKey } from "../../identity-access/application/auth-context";
import { CHANNEL_ACCOUNTS_GUARDS } from "../domain/channel-accounts-constants";
import type { AccountScreenContext } from "./account-screen-access";
import { callerIsScopeConfined } from "./channel-accounts-route-support";

export type ProviderAppRefusal = "support_session" | "not_tenant_wide";

export async function providerAppRefusal(
  context: AccountScreenContext
): Promise<ProviderAppRefusal | null> {
  if (context.auth.context.principalKind === "delegated") {
    return "support_session";
  }

  const { moduleKey, activityCode, action } =
    CHANNEL_ACCOUNTS_GUARDS.manageProviderApps;
  const tenantWide =
    !(await callerIsScopeConfined(context)) &&
    (await holdsTenantWidePermissionKey(
      context.tx,
      context.tenantId,
      context.auth.context.tenantUserId,
      `${moduleKey}.${activityCode}.${action}`
    ));

  return tenantWide ? null : "not_tenant_wide";
}
