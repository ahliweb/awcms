import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { setAccountConnection } from "../../../../../../modules/channel-accounts/application/account-connection-directory";
import {
  accountNotFound,
  asUuid,
  auditChannelAccounts,
  authorizeConnectionBinding,
  badId,
  callerAlsoHolds,
  commonRefusal,
  loadAuthorizedAccount,
  readIdempotencyKey,
  readValidatedBody,
  requireConditionalStepUp,
  runIdempotent
} from "../../../../../../modules/channel-accounts/application/channel-accounts-route-support";
import { fetchConnection } from "../../../../../../modules/channel-accounts/application/connection-directory";
import { defaultSecretStore } from "../../../../../../modules/channel-accounts/application/secret-store";
import { CHANNEL_ACCOUNTS_GUARDS } from "../../../../../../modules/channel-accounts/domain/channel-accounts-constants";
import {
  validateSetConnection,
  type SetConnectionInput
} from "../../../../../../modules/channel-accounts/domain/channel-accounts-validation";

type Prepared = {
  id: string;
  idempotencyKey: string;
  input: SetConnectionInput;
};

/** The refusals that answer 409, with their message. Every other one is 422. */
const CONFLICTS: Partial<Record<string, string>> = {
  ACCOUNT_STATE_INVALID: "Enable the account before you connect it.",
  // The same answer as a registration, so it never says who holds the id.
  ACCOUNT_ALREADY_REGISTERED: "This external account is already registered.",
  ACCOUNT_CONNECTION_CHANGED:
    "The connection of this account changed meanwhile. Load the account and try again."
};

/**
 * `PUT /api/v1/channel-accounts/accounts/{id}/connection` (Issue #2358,
 * ADR-0205) — points a registered account at another authorization of the SAME
 * external account and the same purpose, and connects it. Used when the
 * authorization ended or was revoked, and to connect an account that stayed
 * `pending`: naming its current connection again is enough then.
 *
 * The provider's own answer decides: the subject of the new grant must be the
 * account's external id. The old connection is ended, its token erased, unless
 * another live account still uses it. A revoked account comes back WITHOUT the
 * capabilities it had.
 *
 * HIGH-RISK: `accounts.connect`, the `owner` assignment on the account, the same
 * authority over the new connection as registering an account on it (an id the
 * caller has no authority over answers like one that does not exist),
 * `accounts.disconnect` as well when an old connection would be ended,
 * `Idempotency-Key`, a conditional step-up, and a `warning` audit row.
 */
export const PUT = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (commonRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const input = await readValidatedBody(request, validateSetConnection);

    return input instanceof Response ? input : { id, idempotencyKey, input };
  },
  authorize: CHANNEL_ACCOUNTS_GUARDS.connect,
  handler: async (context) => {
    const refused = commonRefusal(context.auth);

    if (refused) return refused;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;
    const loaded = await loadAuthorizedAccount(
      context,
      prepared.id,
      CHANNEL_ACCOUNTS_GUARDS.connect,
      "owner"
    );

    if ("denied" in loaded) return loaded.denied;

    const { account } = loaded;

    if (account.authMode !== "oauth2") {
      return fail(
        422,
        "AUTH_MODE_INVALID",
        "This account does not use a provider authorization."
      );
    }

    const bindingRefusal = await authorizeConnectionBinding(
      context,
      CHANNEL_ACCOUNTS_GUARDS.connect,
      await fetchConnection(tx, tenantId, prepared.input.connectionId),
      account.businessScope
    );

    if (bindingRefusal) return bindingRefusal;

    // Ending the old authorization is the act of `disconnect`: the right to
    // connect alone does not carry it.
    if (
      account.connectionId &&
      account.connectionId !== prepared.input.connectionId
    ) {
      const previous = await fetchConnection(
        tx,
        tenantId,
        account.connectionId
      );

      if (
        previous?.grantState !== "revoked" &&
        !(await callerAlsoHolds(
          context,
          CHANNEL_ACCOUNTS_GUARDS.disconnect,
          "channel_account"
        ))
      ) {
        return fail(403, "ACCESS_DENIED", "Access denied.");
      }
    }

    const stepUp = await requireConditionalStepUp(context);

    if (stepUp) return stepUp;

    return runIdempotent(
      tx,
      tenantId,
      "channel_accounts_account_connection_set",
      prepared.idempotencyKey,
      actor,
      { id: prepared.id, input: prepared.input },
      async () => {
        const result = await setAccountConnection(
          tx,
          defaultSecretStore,
          tenantId,
          actor,
          prepared.id,
          prepared.input.connectionId,
          account.connectionId
        );

        if (result.outcome === "not_found") return accountNotFound();
        if (result.outcome === "refused") {
          const conflict = CONFLICTS[result.code];

          return fail(
            conflict ? 409 : 422,
            result.code,
            conflict ?? "The account cannot use this connection."
          );
        }

        await auditChannelAccounts(context, {
          action: "channel_accounts.account.connection_set",
          resourceType: "channel_account",
          resourceId: prepared.id,
          severity: "warning",
          message: "Channel account pointed at a provider authorization.",
          attributes: {
            provider: result.account.provider,
            purpose: result.purpose,
            connectionId: result.account.connectionId,
            previousConnectionId: result.previousConnectionId,
            previousConnectionRevoked: result.previousConnectionRevoked,
            capabilitiesWithdrawn: result.capabilitiesWithdrawn
          }
        });

        return {
          status: 200,
          body: {
            ...result.account,
            previousConnectionRevoked: result.previousConnectionRevoked
          }
        };
      }
    );
  }
});
