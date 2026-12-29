/**
 * Pointing an account that is ALREADY registered at another authorization
 * (Issue #2358, ADR-0205). It is how a person brings back an account whose
 * authorization ended or was revoked, and how an account registered before the
 * subject check existed becomes `connected`.
 *
 * It is an act of a person. No job and no migration calls it.
 *
 * The account becomes `connected` on proof, not on trust: the provider named the
 * subject of the new grant when the code was exchanged, and that subject must be
 * the account's own external id.
 */
import { isSocialTokenProvider } from "../domain/connection-purpose";
import {
  fetchAccountRecord,
  isClaimConflict,
  recordAccountHealth,
  revokeOrphanedConnection,
  SUBJECT_VERIFIED_REASON_CODE,
  toPublicAccount,
  type AccountRecord,
  type AccountView
} from "./account-directory";
import type { ConnectionPurpose } from "../domain/connection-purpose";
import type { SecretStorePort } from "./secret-store";

type LockedConnection = {
  id: string;
  provider: string;
  purpose: ConnectionPurpose;
  auth_mode: string;
  grant_state: string;
  external_subject_id: string | null;
};

export type SetAccountConnectionOutcome =
  | {
      outcome: "set";
      account: AccountView;
      purpose: ConnectionPurpose;
      previousConnectionId: string | null;
      previousConnectionRevoked: boolean;
      capabilitiesWithdrawn: number;
    }
  | { outcome: "not_found" }
  | {
      outcome: "refused";
      code:
        | "AUTH_MODE_INVALID"
        | "ACCOUNT_STATE_INVALID"
        | "ACCOUNT_ALREADY_REGISTERED"
        | "ACCOUNT_CONNECTION_CHANGED"
        | "CONNECTION_NOT_FOUND"
        | "CONNECTION_NOT_ACTIVE"
        | "CONNECTION_MISMATCH"
        | "CONNECTION_PURPOSE_MISMATCH";
    };

/**
 * Locks both connections (in id order), then the account: the order every other
 * path takes them in. `expectedConnectionId` is the connection the caller was
 * authorized to end; the account under the lock has to name it still.
 */
async function lockForRebinding(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  connectionId: string,
  expectedConnectionId: string | null
): Promise<{
  account: AccountRecord;
  connections: Map<string, LockedConnection>;
} | null> {
  const ids = [
    ...new Set([
      connectionId,
      ...(expectedConnectionId ? [expectedConnectionId] : [])
    ])
  ];
  const rows = (await tx`
    SELECT id, provider, purpose, auth_mode, grant_state, external_subject_id
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ANY(${tx.array(ids, "uuid")})
    ORDER BY id
    FOR UPDATE
  `) as LockedConnection[];
  const account = await fetchAccountRecord(tx, tenantId, accountId, {
    lock: true
  });

  return account
    ? { account, connections: new Map(rows.map((row) => [row.id, row])) }
    : null;
}

/**
 * `expectedConnectionId`: the connection the account had when the caller was
 * authorized. Ending a connection needs the right to disconnect, and that right
 * was checked for this one only.
 */
export async function setAccountConnection(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string,
  connectionId: string,
  expectedConnectionId: string | null
): Promise<SetAccountConnectionOutcome> {
  const locked = await lockForRebinding(
    tx,
    tenantId,
    accountId,
    connectionId,
    expectedConnectionId
  );

  if (!locked) return { outcome: "not_found" };

  const { account, connections } = locked;

  if (account.connectionId !== expectedConnectionId) {
    return { outcome: "refused", code: "ACCOUNT_CONNECTION_CHANGED" };
  }

  if (
    account.authMode !== "oauth2" ||
    !isSocialTokenProvider(account.provider)
  ) {
    return { outcome: "refused", code: "AUTH_MODE_INVALID" };
  }

  // Turned off by a person: turned on again by that person first.
  if (account.status === "disabled") {
    return { outcome: "refused", code: "ACCOUNT_STATE_INVALID" };
  }

  const next = connections.get(connectionId);
  const previous = account.connectionId
    ? connections.get(account.connectionId)
    : undefined;

  if (!next) return { outcome: "refused", code: "CONNECTION_NOT_FOUND" };
  if (next.provider !== account.provider || next.auth_mode !== "oauth2") {
    return { outcome: "refused", code: "CONNECTION_MISMATCH" };
  }
  if (next.grant_state !== "active") {
    return { outcome: "refused", code: "CONNECTION_NOT_ACTIVE" };
  }
  // An account keeps the purpose it was registered for: its capabilities, its
  // assignees and the job that uses it were chosen for that one.
  if (previous && previous.purpose !== next.purpose) {
    return { outcome: "refused", code: "CONNECTION_PURPOSE_MISMATCH" };
  }
  if (next.external_subject_id !== account.externalId) {
    return { outcome: "refused", code: "CONNECTION_MISMATCH" };
  }

  // Naming the current connection again proves nothing new. It connects an
  // account that never was; one a job reported as degraded waits for the job.
  if (
    account.connectionId === connectionId &&
    account.status !== "pending" &&
    account.status !== "revoked"
  ) {
    return {
      outcome: "set",
      account: toPublicAccount(account),
      purpose: next.purpose,
      previousConnectionId: connectionId,
      previousConnectionRevoked: false,
      capabilitiesWithdrawn: 0
    };
  }

  // First, in one statement and inside a savepoint: becoming `connected` is the
  // moment a `verification`-basis account claims its external id across tenants
  // (ADR-0170). When another tenant holds it, nothing was written yet: the old
  // connection keeps its grant and its token. The account also has to leave the
  // old connection BEFORE that one is ended, or ending it would revoke it too.
  const trx = tx as Bun.TransactionSQL;

  try {
    await trx.savepoint(async (sp) => {
      await sp`
        UPDATE awcms_channel_accounts
        SET connection_id = ${connectionId}, status = 'connected',
            status_reason = NULL, revoked_at = NULL,
            connected_at = CASE WHEN status = 'revoked' THEN now()
                                ELSE COALESCE(connected_at, now()) END,
            updated_by = ${actorTenantUserId}, updated_at = now(),
            version = version + 1
        WHERE tenant_id = ${tenantId} AND id = ${accountId}
      `;
    });
  } catch (error) {
    if (!isClaimConflict(error)) throw error;

    return { outcome: "refused", code: "ACCOUNT_ALREADY_REGISTERED" };
  }

  let capabilitiesWithdrawn = 0;

  if (account.status === "revoked") {
    // Whoever ended the account ended what it was allowed to do. Each
    // permission is recorded again by a person.
    const withdrawn = (await tx`
      UPDATE awcms_channel_account_capabilities
      SET state = 'denied', evidence_kind = NULL, evidence_ref = NULL,
          verified_at = NULL, granted_by = ${actorTenantUserId},
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
        AND state = 'granted'
      RETURNING capability
    `) as unknown[];

    capabilitiesWithdrawn = withdrawn.length;
  }

  await recordAccountHealth(tx, tenantId, accountId, {
    state: "ok",
    reasonCode: SUBJECT_VERIFIED_REASON_CODE
  });

  const previousConnectionRevoked =
    account.connectionId !== null && account.connectionId !== connectionId
      ? await revokeOrphanedConnection(
          tx,
          store,
          tenantId,
          accountId,
          account.connectionId
        )
      : false;
  const refreshed = await fetchAccountRecord(tx, tenantId, accountId);

  return {
    outcome: "set",
    account: toPublicAccount(refreshed!),
    purpose: next.purpose,
    previousConnectionId: account.connectionId,
    previousConnectionRevoked,
    capabilitiesWithdrawn
  };
}
