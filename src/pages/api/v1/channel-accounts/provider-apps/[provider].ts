import { fail } from "../../../../../modules/_shared/api-response";
import {
  defineTenantRoute,
  type TenantRouteHandlerContext
} from "../../../../../modules/_shared/tenant-route";
import { holdsTenantWidePermissionKey } from "../../../../../modules/identity-access/application/auth-context";
import {
  auditChannelAccounts,
  callerIsScopeConfined,
  commonRefusal,
  readIdempotencyKey,
  readValidatedBody,
  requireConditionalStepUp,
  runIdempotent,
  secretStoreUnavailable
} from "../../../../../modules/channel-accounts/application/channel-accounts-route-support";
import {
  removeProviderApp,
  writeProviderApp
} from "../../../../../modules/channel-accounts/application/provider-app-directory";
import { defaultSecretStore } from "../../../../../modules/channel-accounts/application/secret-store";
import { CHANNEL_ACCOUNTS_GUARDS } from "../../../../../modules/channel-accounts/domain/channel-accounts-constants";
import {
  isProviderAppProvider,
  validateWriteProviderApp,
  type ProviderAppProvider,
  type WriteProviderAppInput
} from "../../../../../modules/channel-accounts/domain/provider-app";

type Prepared = { provider: ProviderAppProvider; idempotencyKey: string };

function prepareTarget(
  request: Request,
  params: Record<string, string | undefined>
): Prepared | Response {
  const { provider } = params;

  if (!isProviderAppProvider(provider)) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "provider must be one of facebook, instagram or tiktok."
    );
  }

  const idempotencyKey = readIdempotencyKey(request);

  return idempotencyKey instanceof Response
    ? idempotencyKey
    : { provider, idempotencyKey };
}

/**
 * The app of a tenant is entered by the tenant's own people, so a support
 * session is refused whatever role it was given. It is also tenant-wide state:
 * the permission must come from a tenant-wide grant and the caller must not be
 * confined to business scopes. Then the conditional step-up.
 */
async function refuseUnlessTenantWide(
  context: TenantRouteHandlerContext<unknown>
): Promise<Response | null> {
  if (context.auth.context.principalKind === "delegated") {
    return fail(
      403,
      "SUPPORT_SESSION_FORBIDDEN",
      "A support session cannot enter or remove a tenant's provider app."
    );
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

  if (!tenantWide) return fail(403, "ACCESS_DENIED", "Access denied.");

  return requireConditionalStepUp(context);
}

/**
 * `PUT /api/v1/channel-accounts/provider-apps/{provider}` (Issue #2358,
 * ADR-0205) — WRITE-ONLY. Stores or replaces the tenant's own provider app: the
 * public app id and, encrypted in the vault, the app secret. There is no GET:
 * the response is `{ provider, replaced, cipherVersion }`, and neither the audit
 * row, the stored idempotency response nor any log line carries the secret.
 *
 * HIGH-RISK: `provider_apps.configure` (MFA enrolment required), a tenant-wide
 * caller, a conditional step-up, `Idempotency-Key`, audited at `warning`.
 * Storing an app switches no provider on.
 */
export const PUT = defineTenantRoute<
  Prepared & { input: WriteProviderAppInput }
>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  prepare: async ({ request, params }) => {
    const target = prepareTarget(request, params);

    if (target instanceof Response) return target;

    const input = await readValidatedBody(request, (raw) =>
      validateWriteProviderApp(target.provider, raw)
    );

    return input instanceof Response ? input : { ...target, input };
  },
  authorize: CHANNEL_ACCOUNTS_GUARDS.manageProviderApps,
  handler: async (context) => {
    const refused = commonRefusal(context.auth);

    if (refused) return refused;

    const unavailable = secretStoreUnavailable();

    if (unavailable) return unavailable;

    const denied = await refuseUnlessTenantWide(context);

    if (denied) return denied;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "channel_accounts_provider_app_write",
      prepared.idempotencyKey,
      actor,
      { provider: prepared.provider, input: prepared.input },
      async () => {
        const result = await writeProviderApp(
          tx,
          defaultSecretStore,
          tenantId,
          actor,
          prepared.provider,
          prepared.input
        );

        await auditChannelAccounts(context, {
          action: "channel_accounts.provider_app.write",
          resourceType: "channel_provider_app",
          resourceId: result.id,
          severity: "warning",
          message: "Tenant provider app written (value not recorded).",
          attributes: {
            provider: prepared.provider,
            replaced: result.replaced,
            cipherVersion: result.version,
            ...(result.replaced ? { appIdChanged: result.appIdChanged } : {})
          }
        });

        return {
          status: 200,
          body: {
            provider: prepared.provider,
            replaced: result.replaced,
            cipherVersion: result.version
          }
        };
      }
    );
  }
});

/**
 * `DELETE /api/v1/channel-accounts/provider-apps/{provider}` — deletes the
 * tenant's app of this provider and the ciphertext of its secret. Guarded like
 * the write. It needs no key ring and works while CHANNEL_ACCOUNTS_ENABLED is
 * off, so a tenant can always take its secret back. That is why it does not call
 * `commonRefusal`; a machine credential is refused by the guard, because this
 * route declares no `machineWrite` posture and `configure` is not a read.
 */
export const DELETE = defineTenantRoute<Prepared>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  prepare: ({ request, params }) => prepareTarget(request, params),
  authorize: CHANNEL_ACCOUNTS_GUARDS.manageProviderApps,
  handler: async (context) => {
    const denied = await refuseUnlessTenantWide(context);

    if (denied) return denied;

    const { tx, tenantId, auth, prepared } = context;

    return runIdempotent(
      tx,
      tenantId,
      "channel_accounts_provider_app_remove",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { provider: prepared.provider },
      async () => {
        const removed = await removeProviderApp(
          tx,
          defaultSecretStore,
          tenantId,
          prepared.provider
        );

        if (!removed) {
          return fail(404, "RESOURCE_NOT_FOUND", "Provider app not found.");
        }

        await auditChannelAccounts(context, {
          action: "channel_accounts.provider_app.remove",
          resourceType: "channel_provider_app",
          resourceId: removed.id,
          severity: "warning",
          message: "Tenant provider app removed; stored credential erased.",
          attributes: { provider: prepared.provider }
        });

        return {
          status: 200,
          body: { provider: prepared.provider, removed: true }
        };
      }
    );
  }
});
