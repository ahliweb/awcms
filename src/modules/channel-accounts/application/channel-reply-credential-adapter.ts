/**
 * The `ChannelReplyCredentialPort` adapter (Issue #2333, ADR-0148 section 5):
 * the access token of one account that may REPLY, for a job that logs in as
 * `awcms_channel_reply` (sql/1005).
 *
 * ## Closed by default
 *
 * Nothing composes this file, the role cannot log in, and no job holds the key
 * ring for it. The module that sends replies composes it in its own job. It is
 * apart from the sender credential adapter because those jobs pass that
 * whole object around, and none of them may answer a reply.
 *
 * ## Two layers that do not depend on each other
 *
 * The resolver asks for the full verdict (account, grant, capability, evidence,
 * matrix version) before any secret is read. The row policies decide on their
 * own which secret the role can see. A refusal that only the database makes
 * reads as "not found" and is answered `SECRET_STORE_UNAVAILABLE`: a hold.
 *
 * The expiry is read on the DATABASE clock, the one the policy uses, so the two
 * cannot disagree.
 */
import { log } from "../../../lib/logging/logger";
import type {
  ChannelReplyCredentialPort,
  ReplyCredentialRejectionOutcome,
  ReplyCredentialUnavailableReason
} from "../../_shared/ports/channel-account-port";
import {
  evaluateAccountForCapability,
  reasonForGrantState
} from "./channel-account-port-adapter";
import {
  defaultSecretStore,
  SecretStoreError,
  type SecretStorePort
} from "./secret-store";

export const CHANNEL_REPLY_ROLE_NAME = "awcms_channel_reply";

/** The kinds whose token this repository can obtain; the policy of sql/1005 names the same pairs. */
const REPLY_SENDER_SHAPES: ReadonlySet<string> = new Set([
  "facebook/page",
  "instagram/professional_account"
]);

export function isReplySenderShape(
  provider: string,
  accountKind: string
): boolean {
  return REPLY_SENDER_SHAPES.has(`${provider}/${accountKind}`);
}

type ConnectionRow = {
  grant_state: string;
  access_secret_id: string | null;
  expired: boolean;
};

async function loadAccessSecret(
  tx: Bun.SQL,
  tenantId: string,
  connectionId: string
): Promise<
  { secretId: string } | { reason: ReplyCredentialUnavailableReason }
> {
  const rows = (await tx`
    SELECT grant_state, access_secret_id,
           (expires_at IS NOT NULL AND expires_at <= now()) AS expired
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
  `) as ConnectionRow[];
  const connection = rows[0];
  const grantReason = reasonForGrantState(connection?.grant_state ?? "missing");

  if (!connection || grantReason) {
    return { reason: grantReason ?? "CONNECTION_NOT_ACTIVE" };
  }

  if (connection.expired) return { reason: "CONNECTION_EXPIRED" };

  return connection.access_secret_id
    ? { secretId: connection.access_secret_id }
    : { reason: "CREDENTIAL_UNAVAILABLE" };
}

/**
 * Both: a login that only assumed the role (`SET ROLE`), such as the one
 * readiness uses, is not a reply job.
 */
async function isReplyJob(tx: Bun.SQL, tenantId: string): Promise<boolean> {
  const role = (await tx`
    SELECT session_user = ${CHANNEL_REPLY_ROLE_NAME}
           AND current_user = ${CHANNEL_REPLY_ROLE_NAME} AS ok
  `) as { ok: boolean }[];

  if (role[0]?.ok) return true;

  log("error", "channel_accounts.reply_credential.wrong_role", {
    tenantId,
    moduleKey: "channel_accounts"
  });

  return false;
}

export function createChannelReplyCredentialAdapter(
  options: { store?: SecretStorePort; env?: NodeJS.ProcessEnv } = {}
): ChannelReplyCredentialPort {
  const store = options.store ?? defaultSecretStore;
  const evaluate = (
    tx: Bun.SQL,
    input: { tenantId: string; accountId: string },
    capability: "reply" | "dm" | "comments"
  ) =>
    evaluateAccountForCapability(
      tx,
      options.env ?? process.env,
      input,
      capability,
      {
        isRightKind: (account) =>
          isReplySenderShape(account.provider, account.account_kind),
        wrongKindReason: "NOT_A_REPLY_SENDER"
      }
    );

  return {
    async resolveReplyCredential(tx, { tenantId, accountId }) {
      if (!(await isReplyJob(tx, tenantId))) {
        return { ok: false, reason: "NOT_THE_REPLY_ROLE" };
      }

      const verdict = await evaluate(tx, { tenantId, accountId }, "reply");

      if (!verdict.usable) {
        return {
          ok: false,
          reason: verdict.reason as ReplyCredentialUnavailableReason
        };
      }

      const { account } = verdict;

      if (!account.connection_id) {
        return { ok: false, reason: "CREDENTIAL_UNAVAILABLE" };
      }

      const answers = {
        dm: (await evaluate(tx, { tenantId, accountId }, "dm")).usable,
        comments: (await evaluate(tx, { tenantId, accountId }, "comments"))
          .usable
      };

      // A token refresh replaces the secret and deletes the old one between the
      // two reads below (sql/670): the pointer is followed once more, never in a
      // loop.
      for (let attempt = 0; ; attempt += 1) {
        const reference = await loadAccessSecret(
          tx,
          tenantId,
          account.connection_id
        );

        if ("reason" in reference) {
          return { ok: false, reason: reference.reason };
        }

        try {
          return {
            ok: true,
            credential: await store.resolve(tx, {
              tenantId,
              secretId: reference.secretId,
              purpose: "provider_access_token"
            }),
            credentialRef: reference.secretId,
            answers,
            account: {
              provider: account.provider,
              accountKind: account.account_kind,
              externalId: account.external_id
            }
          };
        } catch (error) {
          // tx-swallow-ok: a SecretStoreError is raised before any statement (no
          // key ring) or after a SUCCESSFUL select, so the transaction is not
          // aborted; a database error is rethrown.
          if (!(error instanceof SecretStoreError)) throw error;
          if (error.code === "SECRET_NOT_FOUND" && attempt === 0) continue;

          log("error", "channel_accounts.reply_credential.unavailable", {
            tenantId,
            moduleKey: "channel_accounts",
            code: error.code
          });

          return { ok: false, reason: "SECRET_STORE_UNAVAILABLE" };
        }
      }
    },

    async reportReplyCredentialRejected(
      tx,
      { tenantId, accountId, credentialRef }
    ) {
      if (!(await isReplyJob(tx, tenantId))) return "NOT_FOUND";

      const rows = (await tx`
        SELECT awcms_channel_report_reply_credential_rejected(
          ${tenantId}, ${accountId}, ${credentialRef}) AS outcome
      `) as { outcome: ReplyCredentialRejectionOutcome }[];

      return rows[0]!.outcome;
    }
  };
}
