import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  accountNotFound,
  asUuid,
  auditChannelAccounts,
  badId,
  callerIsScopeConfined,
  commonRefusal,
  loadAuthorizedAccount,
  readIdempotencyKey,
  readValidatedBody,
  requireConditionalStepUp,
  runIdempotent
} from "../../../../../../modules/channel-accounts/application/channel-accounts-route-support";
import { setBotPublishAuthorization } from "../../../../../../modules/channel-accounts/application/publish-authorization-directory";
import { CHANNEL_ACCOUNTS_GUARDS } from "../../../../../../modules/channel-accounts/domain/channel-accounts-constants";
import {
  validatePublishAuthorization,
  type PublishAuthorizationInput
} from "../../../../../../modules/channel-accounts/domain/channel-accounts-validation";

type Prepared = {
  id: string;
  idempotencyKey: string;
  input: PublishAuthorizationInput;
};

/**
 * `PUT /api/v1/channel-accounts/accounts/{id}/publish-authorization` (Issue
 * #1712, ADR-0180 option b) — authorise (`authorized: true`) or withdraw
 * (`false`) a connected Telegram bot to lend its token to publishing channels.
 *
 * Without the marker the social dispatcher cannot read or use the bot's token
 * and no channel can be registered under the bot, so the token of a bot also
 * used for conversations is never reachable through the publishing role. The
 * default is closed. The marker is cleared by the database when the bot becomes
 * revoked, disabled or deleted, and by the credential write when its token is
 * replaced.
 *
 * HIGH-RISK: `publish_authorizations.configure`, `Idempotency-Key`, a
 * conditional step-up (a person with an MFA factor must present a fresh one),
 * the `owner` assignment on the bot, a caller NOT confined to business scopes
 * when the bot is tenant-wide, and a `warning` audit row when the state
 * changes. Idempotent: the state the bot already has changes nothing.
 */
export const PUT = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const input = await readValidatedBody(
      request,
      validatePublishAuthorization
    );

    return input instanceof Response ? input : { id, idempotencyKey, input };
  },
  authorize: CHANNEL_ACCOUNTS_GUARDS.managePublishAuthorization,
  handler: async (context) => {
    const refused = commonRefusal(context.auth);

    if (refused) return refused;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;
    const loaded = await loadAuthorizedAccount(
      context,
      prepared.id,
      CHANNEL_ACCOUNTS_GUARDS.managePublishAuthorization,
      "owner"
    );

    if ("denied" in loaded) return loaded.denied;

    // A tenant-wide bot's marker is tenant-wide state, which a scope-confined
    // caller (pending confinements included) does not hold. The same 404 as an
    // invisible account: no existence oracle.
    if (
      loaded.account.businessScope === null &&
      (await callerIsScopeConfined(context))
    ) {
      return accountNotFound();
    }

    const stepUp = await requireConditionalStepUp(context);

    if (stepUp) return stepUp;

    return runIdempotent(
      tx,
      tenantId,
      "channel_accounts_publish_authorization_set",
      prepared.idempotencyKey,
      actor,
      { id: prepared.id, input: prepared.input },
      async () => {
        const result = await setBotPublishAuthorization(
          tx,
          tenantId,
          actor,
          prepared.id,
          prepared.input.authorized
        );

        if (result.outcome === "refused") {
          if (result.code === "NOT_FOUND") return accountNotFound();

          return result.code === "NOT_A_PUBLISHING_BOT"
            ? fail(
                422,
                "NOT_A_PUBLISHING_BOT",
                "Only a Telegram bot can be authorised to let its channels publish."
              )
            : fail(
                409,
                "ACCOUNT_STATE_INVALID",
                "The bot must be connected before it can be authorised to publish."
              );
        }

        if (result.changed) {
          await auditChannelAccounts(context, {
            action: "channel_accounts.account.publish_authorization_set",
            resourceType: "channel_account",
            resourceId: prepared.id,
            severity: "warning",
            message: "Channel account publish authorisation set.",
            attributes: { authorized: result.authorized }
          });
        }

        return {
          status: 200,
          body: {
            accountId: prepared.id,
            publishAuthorized: result.authorized,
            publishAuthorizedAt: result.authorizedAt
          }
        };
      }
    );
  }
});
