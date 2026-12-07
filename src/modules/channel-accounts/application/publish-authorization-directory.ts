/**
 * The explicit "may publish" marker of a Telegram bot (Issue #1712, ADR-0180
 * option (b), owner decision of 2 December 2026).
 *
 * A Telegram CHANNEL publishes with its authorising bot's token, and the social
 * dispatcher can decrypt that token. A bot also used for customer conversations
 * would then be exposed to a compromised dispatcher, so the token of a bot is
 * reachable by the dispatcher (its row policies, `sql/661`) and by the rights
 * verification only after a PERSON holding
 * `channel_accounts.publish_authorizations.configure` said, for that bot, that
 * channels may borrow it. The default is closed.
 *
 * This file is the ONLY writer of `publish_authorized`: the route calls
 * {@link setBotPublishAuthorization}; the credential write calls
 * {@link clearBotPublishAuthorization}. A static test
 * (`tests/channel-accounts-publish-authorization-sole-writer.test.ts`) holds
 * that no other file under `src/` writes the column. The database adds its own
 * walls (`sql/660`): the marker is never set on CREATE by a role that is not a
 * superuser, can be raised only on a connected Telegram bot, is cleared when
 * the account becomes revoked, disabled or deleted and whenever its credential
 * reference changes, and no role but the application's holds a write on it.
 */

export type SetPublishAuthorizationOutcome =
  | {
      outcome: "set";
      authorized: boolean;
      /** `false` when the account already had the requested state: nothing was written. */
      changed: boolean;
      authorizedAt: string | null;
    }
  | {
      outcome: "refused";
      code: "NOT_FOUND" | "NOT_A_PUBLISHING_BOT" | "NOT_CONNECTED";
    };

type MarkerRow = {
  provider: string;
  account_kind: string;
  auth_mode: string;
  status: string;
  publish_authorized: boolean;
  publish_authorized_at: Date | null;
};

/**
 * Raises or withdraws the marker of one live bot of the caller's tenant, under
 * the row lock. Raising needs a `connected` Telegram bot with a bot token (the
 * guard trigger of `sql/660` refuses anything else); withdrawing is allowed in
 * any state, so a bot that went bad can always be shut. Idempotent: the state
 * the account already has changes nothing and reports `changed: false`.
 */
export async function setBotPublishAuthorization(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string,
  authorized: boolean
): Promise<SetPublishAuthorizationOutcome> {
  const rows = (await tx`
    SELECT provider, account_kind, auth_mode, status, publish_authorized,
           publish_authorized_at
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
    FOR UPDATE
  `) as MarkerRow[];
  const current = rows[0];

  if (!current) return { outcome: "refused", code: "NOT_FOUND" };

  if (
    current.provider !== "telegram" ||
    current.account_kind !== "bot" ||
    current.auth_mode !== "bot_token"
  ) {
    return { outcome: "refused", code: "NOT_A_PUBLISHING_BOT" };
  }

  if (current.publish_authorized === authorized) {
    return {
      outcome: "set",
      authorized,
      changed: false,
      authorizedAt: current.publish_authorized_at?.toISOString() ?? null
    };
  }

  if (authorized && current.status !== "connected") {
    return { outcome: "refused", code: "NOT_CONNECTED" };
  }

  const updated = (await tx`
    UPDATE awcms_channel_accounts
    SET publish_authorized = ${authorized},
        publish_authorized_at = CASE WHEN ${authorized}::boolean THEN now() ELSE NULL END,
        updated_by = ${actorTenantUserId}, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
    RETURNING publish_authorized_at
  `) as { publish_authorized_at: Date | null }[];

  return {
    outcome: "set",
    authorized,
    changed: true,
    authorizedAt: updated[0]?.publish_authorized_at?.toISOString() ?? null
  };
}

/**
 * Withdraws the marker of a bot whose credential was just replaced: the person
 * authorised THAT token, and a new one could belong to another bot (a
 * conversation bot's). Returns whether a marker was cleared. The caller holds
 * the account row lock (`writeAccountCredential` does).
 */
export async function clearBotPublishAuthorization(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string
): Promise<boolean> {
  const rows = (await tx`
    UPDATE awcms_channel_accounts
    SET publish_authorized = false, publish_authorized_at = NULL,
        updated_by = ${actorTenantUserId}, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
      AND deleted_at IS NULL AND publish_authorized
    RETURNING id
  `) as unknown[];

  return rows.length > 0;
}

/**
 * Whether the bot carries the marker, as the credential path and the
 * publisher check ask it at enqueue, at every claim and at decrypt. Readable by
 * the dispatcher's role (`sql/660`); under that role an unauthorised bot is not
 * even a visible row (`sql/661`), so the answer is `false` either way.
 */
export async function isBotPublishAuthorized(
  tx: Bun.SQL,
  tenantId: string,
  botAccountId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT publish_authorized
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${botAccountId}
      AND provider = 'telegram' AND account_kind = 'bot'
      AND deleted_at IS NULL
  `) as { publish_authorized: boolean }[];

  return rows[0]?.publish_authorized === true;
}
