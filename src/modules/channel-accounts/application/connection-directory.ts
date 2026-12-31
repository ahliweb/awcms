/**
 * Provider connections and the OAuth grant lifecycle (Issue #1140, ADR-0148
 * sections 5 and pack threats T1, T12).
 *
 * ## What lives here, and what does not
 *
 * Here: the `state` nonce and PKCE pair, the verified callback, the durable
 * hand-off row, the grant state machine, revocation, and the server-side
 * refresh LEASE. Not here: the authorisation URL of any provider (the adapter's
 * pure function, `oauth-adapter-registry.ts`) and every provider HTTP call.
 * The token exchange and the refresh itself are provider I/O and run outside any
 * transaction in the connector's job (ADR-0148 I10); this module gives that job
 * the three calls it needs: {@link activateConnectionGrant},
 * {@link acquireRefreshLease} + {@link completeRefresh} / {@link failRefresh}.
 *
 * ## The callback is bound to four things, and answers one way
 *
 * The `state` must (1) exist, (2) be unexpired and unconsumed, (3) have been
 * started by THIS tenant and THIS person, and (4) in THIS session (ADR-0205).
 * Every failure returns the same `STATE_INVALID`: which of the four failed is
 * not an oracle for a forger. The
 * tenant is also carried inside the state parameter (as the SSO flow does) and
 * must equal the request's tenant, so a callback cannot be pointed at another
 * tenant than the one that started it.
 */
import { createHash } from "node:crypto";

import {
  buildOAuthStateParam,
  computePkceChallengeS256,
  generateOAuthState,
  generatePkceVerifier,
  hashOAuthState,
  parseOAuthStateParam
} from "../../../lib/auth/oauth-state-token";
import {
  OAUTH_STATE_TTL_SECONDS,
  REFRESH_LEASE_SECONDS,
  type ChannelGrantState
} from "../domain/channel-accounts-constants";
import { resolveChannelOAuthRedirectUri } from "../domain/channel-accounts-config";
import { getProviderRow } from "../domain/provider-matrix";
import type { OAuthStartInput } from "../domain/channel-accounts-validation";
import {
  SOCIAL_TOKEN_PROVIDERS,
  conversationScopesOf,
  type ConnectionPurpose
} from "../domain/connection-purpose";
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetCursorCreatedAtSql
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  channelOAuthScopesAcceptable,
  getChannelOAuthAdapter
} from "./oauth-adapter-registry";
import { SecretStoreError } from "./secret-store-error";
import type { SecretStorePort } from "./secret-store";
import { revokeAccountsWebhookSubscriptions } from "./webhook-subscription-end";

const MAX_PENDING_STATES_PER_PERSON = 10;
const MAX_REFRESH_FAILURES = 5;
const MAX_REFRESH_BACKOFF_SECONDS = 3600;

/**
 * A tagged SHA-256 of a PUBLIC, non-secret value (this deployment's own redirect
 * URI, a list of granted OAuth scope names), kept so a later request can be
 * compared with what the flow started with. It is a fingerprint for equality,
 * never a password or credential hash (CodeQL alert 200 is that false positive).
 */
function publicValueDigest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export type ConnectionView = {
  id: string;
  provider: string;
  /** What the person authorized (ADR-0205). Never changes. */
  purpose: ConnectionPurpose;
  authMode: string;
  grantState: ChannelGrantState;
  label: string | null;
  grantedScopes: string[];
  issuedAt: string | null;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  revokedAt: string | null;
  /** Whether an access credential is stored. Never the reference, never the value. */
  hasAccessCredential: boolean;
  /** An authorisation code waits for its token exchange. */
  awaitingExchange: boolean;
  connectedBy: string | null;
  /** The authority boundary of the grant; null = tenant-wide. */
  businessScope: { type: string; id: string } | null;
  createdAt: string;
};

type ConnectionRow = {
  id: string;
  provider: string;
  purpose: ConnectionPurpose;
  auth_mode: string;
  grant_state: ChannelGrantState;
  label: string | null;
  granted_scopes: string[];
  issued_at: Date | null;
  expires_at: Date | null;
  refresh_expires_at: Date | null;
  revoked_at: Date | null;
  access_secret_id: string | null;
  pending_code_secret_id: string | null;
  connected_by: string | null;
  business_scope_type: string | null;
  business_scope_id: string | null;
  created_at: Date;
};

const CONNECTION_COLUMNS = `id, provider, purpose, auth_mode, grant_state, label,
  granted_scopes, issued_at, expires_at, refresh_expires_at, revoked_at,
  access_secret_id, pending_code_secret_id, connected_by,
  business_scope_type, business_scope_id, created_at`;

function toConnectionView(row: ConnectionRow): ConnectionView {
  return {
    id: row.id,
    provider: row.provider,
    purpose: row.purpose,
    authMode: row.auth_mode,
    grantState: row.grant_state,
    label: row.label,
    grantedScopes: row.granted_scopes,
    issuedAt: row.issued_at?.toISOString() ?? null,
    expiresAt: row.expires_at?.toISOString() ?? null,
    refreshExpiresAt: row.refresh_expires_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    hasAccessCredential: row.access_secret_id !== null,
    awaitingExchange: row.pending_code_secret_id !== null,
    connectedBy: row.connected_by,
    businessScope:
      row.business_scope_type && row.business_scope_id
        ? { type: row.business_scope_type, id: row.business_scope_id }
        : null,
    createdAt: row.created_at.toISOString()
  };
}

export type ListConnectionsResult =
  | { ok: true; items: ConnectionView[]; nextCursor: string | null }
  | { ok: false; code: "INVALID_CURSOR" };

/**
 * Newest first, keyset-paginated (#1215 N3: this was `LIMIT 200` with no way to
 * reach the 201st connection). The cursor follows the RAW page, so a caller that
 * later filters rows out by visibility sees a short page, never a skipped or
 * repeated row.
 */
export async function listConnections(
  tx: Bun.SQL,
  tenantId: string,
  query: { provider: string | null; limit: number; cursor: string | null }
): Promise<ListConnectionsResult> {
  const cursor = query.cursor ? decodeKeysetCursor(query.cursor) : null;

  if (query.cursor && !cursor) return { ok: false, code: "INVALID_CURSOR" };

  const rows = (await tx`
    SELECT ${tx.unsafe(CONNECTION_COLUMNS)},
           ${tx.unsafe(keysetCursorCreatedAtSql())} AS created_at_cursor
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId}
      AND (${query.provider}::text IS NULL OR provider = ${query.provider})
      AND (${cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (created_at, id) <
              (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT ${query.limit + 1}
  `) as (ConnectionRow & { created_at_cursor: string })[];
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];

  return {
    ok: true,
    items: page.map(toConnectionView),
    nextCursor:
      rows.length > query.limit && last
        ? encodeKeysetCursor(last.created_at_cursor, last.id)
        : null
  };
}

/**
 * `lock: true` takes the row lock: callers that decide something from the state
 * (activation, failure, revocation authority) must not race a revocation.
 */
export async function fetchConnection(
  tx: Bun.SQL,
  tenantId: string,
  connectionId: string,
  options: { lock?: boolean } = {}
): Promise<ConnectionView | null> {
  const rows = (
    options.lock
      ? await tx`
    SELECT ${tx.unsafe(CONNECTION_COLUMNS)}
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
    FOR UPDATE
  `
      : await tx`
    SELECT ${tx.unsafe(CONNECTION_COLUMNS)}
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
  `
  ) as ConnectionRow[];

  return rows.length === 0 ? null : toConnectionView(rows[0]!);
}

/** Several connections of one tenant in one statement. */
export async function fetchConnectionsByIds(
  tx: Bun.SQL,
  tenantId: string,
  connectionIds: readonly string[]
): Promise<ConnectionView[]> {
  if (connectionIds.length === 0) return [];

  const rows = (await tx`
    SELECT ${tx.unsafe(CONNECTION_COLUMNS)}
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId}
      AND id = ANY(${tx.array([...connectionIds], "uuid")})
  `) as ConnectionRow[];

  return rows.map(toConnectionView);
}

// ---------------------------------------------------------------------------
// Bounded sweep of abandoned authorisations
// ---------------------------------------------------------------------------

/** A hand-off nobody exchanged within a day is abandoned: its code must not sit encrypted forever. */
const STALE_PENDING_CONNECTION_SECONDS = 24 * 60 * 60;

/**
 * Removes what an abandoned authorisation leaves behind, in bounded batches for
 * ONE tenant: expired states that no connection references (with their PKCE
 * verifier ciphertext) and `pending` connections whose code was never exchanged
 * (failed, hand-off secrets erased). Called on the write path of
 * {@link startOAuthGrant} AND, since #1215 N2, by the scheduled job
 * `channel-accounts:oauth-state:sweep` (a tenant that never starts another flow
 * is no longer left holding its last abandoned verifier and hand-off code until
 * it does). Growth stays bounded without an orphaned ciphertext row. This is the
 * `purgeFunctionRef` of the `awcms_channel_oauth_states` lifecycle descriptor.
 */
export async function sweepExpiredOAuthStates(
  tx: Bun.SQL,
  store: Pick<SecretStorePort, "remove">,
  tenantId: string,
  now: Date,
  limit = 50
): Promise<{ statesDeleted: number; connectionsFailed: number }> {
  const stale = (await tx`
    SELECT id FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND grant_state = 'pending'
      AND created_at < ${new Date(now.getTime() - STALE_PENDING_CONNECTION_SECONDS * 1000)}
    ORDER BY created_at LIMIT ${limit}
  `) as { id: string }[];
  let connectionsFailed = 0;

  for (const row of stale) {
    if (await failConnectionGrant(tx, store, tenantId, row.id)) {
      connectionsFailed += 1;
    }
  }

  const expired = (await tx`
    DELETE FROM awcms_channel_oauth_states AS s
    WHERE s.id IN (
      SELECT o.id FROM awcms_channel_oauth_states AS o
      WHERE o.tenant_id = ${tenantId} AND o.expires_at < ${now}
        AND NOT EXISTS (
          SELECT 1 FROM awcms_channel_provider_connections AS c
          WHERE c.tenant_id = o.tenant_id AND c.oauth_state_id = o.id)
      ORDER BY o.created_at LIMIT ${limit})
      AND s.tenant_id = ${tenantId}
    RETURNING s.pkce_secret_id
  `) as { pkce_secret_id: string | null }[];

  for (const row of expired) {
    if (row.pkce_secret_id) {
      await store.remove(tx, tenantId, row.pkce_secret_id);
    }
  }

  return { statesDeleted: expired.length, connectionsFailed };
}

/**
 * ADR-0174 section 2, owner decision Q9: a connection that names an external
 * subject (one connection per Facebook Page) and that no live account claims
 * within this window is revoked, and its ciphertext hard-deleted.
 */
export const UNCLAIMED_CONNECTION_SECONDS = 24 * 60 * 60;

/**
 * The providers whose SUBJECT IS THE ACCOUNT, so that binding one means
 * something. Narrower than the six of `sql/479` on purpose: for `facebook`,
 * `linkedin`, `youtube` and `tiktok` the token holder is NOT the account
 * (`sql/318`: one connection exposes several accounts), so a subject bound
 * there would refuse every legitimate registration. `sql/999` holds the same
 * list and is the boundary; this copy exists so a connection of the other five
 * never calls that definer at all.
 */
export const SUBJECT_IS_ACCOUNT_PROVIDERS: ReadonlySet<string> = new Set([
  "instagram"
]);

export { SOCIAL_TOKEN_PROVIDERS };

/**
 * Revokes, in a bounded batch for ONE tenant, the social connections that name
 * an external subject and that no live account has claimed within
 * {@link UNCLAIMED_CONNECTION_SECONDS} (ADR-0174 slice S1, scheduled since S2).
 *
 * Scope: the six social providers whose tokens `awcms_social_token` (sql/479)
 * manages. The SQL selects ONLY rows it will revoke (a revoked row leaves the
 * filter), oldest first with the id as tie-breaker, so a backlog above `limit`
 * drains over successive runs and none starves. The window rests on
 * `created_at` and `external_subject_id`, neither of which the token role can
 * write (audit lesson 5).
 *
 * Each candidate goes through {@link revokeUnclaimedConnection}, which takes
 * the row lock and only THEN decides (S1 audit L4). A `failed` connection that
 * still references a token is included only with `includeFailed` (the app
 * path, `startOAuthGrant`): the token role cannot see a failed grant's token,
 * so it could not erase it (sql/482), and the scheduled job leaves those to the
 * app path.
 */
export async function sweepUnclaimedConnections(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  now: Date,
  limit = 50,
  options: { includeFailed?: boolean; correlationId?: string } = {}
): Promise<{ connectionsRevoked: number; errors: number }> {
  void store;
  const includeFailed = options.includeFailed ?? true;
  const cutoff = new Date(now.getTime() - UNCLAIMED_CONNECTION_SECONDS * 1000);
  const unclaimed = (await tx`
    SELECT c.id FROM awcms_channel_provider_connections AS c
    WHERE c.tenant_id = ${tenantId}
      AND c.external_subject_id IS NOT NULL
      AND (c.grant_state IN ('active', 'expired')
           OR (${includeFailed}::boolean
               AND c.grant_state = 'failed'
               AND (c.access_secret_id IS NOT NULL
                    OR c.refresh_secret_id IS NOT NULL)))
      AND c.provider = ANY(${tx.array([...SOCIAL_TOKEN_PROVIDERS], "text")})
      AND c.created_at < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM awcms_channel_accounts AS a
        WHERE a.tenant_id = c.tenant_id AND a.connection_id = c.id
          AND a.deleted_at IS NULL AND a.status <> 'revoked')
    ORDER BY c.created_at, c.id
    LIMIT ${limit}
  `) as { id: string }[];
  let connectionsRevoked = 0;
  let errors = 0;

  // Security audit L4 of PR #1638: each row in its own savepoint, so one row
  // the database refuses (or whose tokens cannot all be erased) is rolled
  // back ALONE, audited, counted, and skipped; the rest of the batch is
  // revoked. The next sweep retries it.
  for (const row of unclaimed) {
    try {
      // Every caller passes its open transaction (the OAuth start route, the
      // token job's tenant pass); `savepoint` exists only on that type.
      const outcome = await (tx as Bun.TransactionSQL).savepoint((sp) =>
        revokeUnclaimedConnection(sp, tenantId, row.id, now, {
          includeFailed,
          correlationId: options.correlationId
        })
      );

      if (outcome === "revoked") connectionsRevoked += 1;
    } catch {
      // tx-swallow-ok: the failed row ran inside its own savepoint, which is
      // rolled back; the outer transaction is healthy.
      errors += 1;

      // Issue #1825 (audit M-1): the token role may write this row only for a
      // connection that is `active` or `expired` (sql/831), which is what the
      // savepoint's rollback left, so the scheduled sweep always qualifies. A
      // row the policy refuses (the app path's `includeFailed` run as that
      // role, or a state a concurrent writer moved) must not abort the batch:
      // it gets its own savepoint, and the failure is already counted above.
      try {
        await (tx as Bun.TransactionSQL).savepoint((sp) =>
          recordAuditEvent(sp, {
            tenantId,
            moduleKey: "channel_accounts",
            action: "channel_accounts.connection.unclaimed_revoke_failed",
            resourceType: "channel_provider_connection",
            resourceId: row.id,
            severity: "warning",
            message: UNCLAIMED_REVOKE_FAILED_MESSAGE,
            attributes: {},
            correlationId: options.correlationId
          })
        );
      } catch {
        // tx-swallow-ok: the refused audit row ran inside its own savepoint,
        // which is rolled back; the outer transaction is healthy and the
        // failure of this row is counted in `errors`.
      }
    }
  }

  return { connectionsRevoked, errors };
}

/**
 * Revokes ONE unclaimed connection, deciding only after the row lock is held
 * (S1 audit L4). Binding an account to a connection takes a key-share lock on
 * the connection row (its foreign key), which `FOR UPDATE` excludes: once the
 * lock is ours, the re-check below sees every account bound before it, and no
 * account can be bound until this transaction ends.
 *
 * The grant becomes `revoked` and its token ciphertext is deleted in ONE
 * statement (a writable CTE). That is what lets the token role do it: the
 * delete still sees each token through the reference the same statement
 * clears, and the foreign key is checked at the end of the statement. Two
 * statements (clear, then delete) would leave the role unable to see, and so
 * to delete, the ciphertext. No account is touched: by definition none is
 * bound. One `warning` audit row, with no actor (a system revocation).
 */
export async function revokeUnclaimedConnection(
  tx: Bun.SQL,
  tenantId: string,
  connectionId: string,
  now: Date,
  options: { includeFailed?: boolean; correlationId?: string } = {}
): Promise<"revoked" | "skipped"> {
  const cutoff = new Date(now.getTime() - UNCLAIMED_CONNECTION_SECONDS * 1000);
  const rows = (await tx`
    SELECT provider, grant_state, external_subject_id, created_at,
           access_secret_id, refresh_secret_id, pending_code_secret_id
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
    FOR UPDATE
  `) as {
    provider: string;
    grant_state: ChannelGrantState;
    external_subject_id: string | null;
    created_at: Date;
    access_secret_id: string | null;
    refresh_secret_id: string | null;
    pending_code_secret_id: string | null;
  }[];
  const row = rows[0];
  const revocable =
    row !== undefined &&
    row.external_subject_id !== null &&
    (SOCIAL_TOKEN_PROVIDERS as readonly string[]).includes(row.provider) &&
    row.created_at.getTime() < cutoff.getTime() &&
    (row.grant_state === "active" ||
      row.grant_state === "expired" ||
      ((options.includeFailed ?? true) &&
        row.grant_state === "failed" &&
        (row.access_secret_id !== null || row.refresh_secret_id !== null)));

  if (!row || !revocable) return "skipped";

  const claimed = (await tx`
    SELECT 1 FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}
      AND deleted_at IS NULL AND status <> 'revoked'
    LIMIT 1
  `) as unknown[];

  if (claimed.length > 0) return "skipped";

  const secretIds = [
    row.access_secret_id,
    row.refresh_secret_id,
    row.pending_code_secret_id
  ].filter((id): id is string => id !== null);
  const erased = (await tx`
    WITH erased AS (
      DELETE FROM awcms_channel_secrets
      WHERE tenant_id = ${tenantId}
        AND id = ANY(${tx.array(secretIds, "uuid")})
      RETURNING id
    ), revoked AS (
      UPDATE awcms_channel_provider_connections
      SET grant_state = 'revoked', revoked_at = now(),
          access_secret_id = NULL, refresh_secret_id = NULL,
          pending_code_secret_id = NULL, refresh_lease_until = NULL,
          updated_at = now(), version = version + 1
      WHERE tenant_id = ${tenantId} AND id = ${connectionId}
      RETURNING 1
    )
    SELECT (SELECT count(*)::int FROM erased) AS erased,
           (SELECT count(*)::int FROM revoked) AS revoked
  `) as { erased: number; revoked: number }[];

  // Every referenced token must be gone with the grant. A mismatch means a
  // token was invisible to this role: refuse (the transaction rolls back)
  // rather than leave ciphertext without a reference.
  if (
    erased[0]?.revoked !== 1 ||
    erased[0]?.erased !== new Set(secretIds).size
  ) {
    throw new Error(
      "channel_accounts: an unclaimed connection could not be revoked with all of its tokens erased"
    );
  }

  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: "channel_accounts",
    action: "channel_accounts.connection.unclaimed_revoked",
    resourceType: "channel_provider_connection",
    resourceId: connectionId,
    severity: "warning",
    message: UNCLAIMED_REVOKED_MESSAGE,
    attributes: { provider: row.provider },
    correlationId: options.correlationId
  });

  return "revoked";
}

/** The audit messages the token role may write, byte for byte (sql/482). */
export const EXCHANGE_COMPLETED_MESSAGE =
  "A provider connection hand-off was exchanged and its tokens stored.";
export const EXCHANGE_FAILED_MESSAGE =
  "A provider connection hand-off could not be exchanged; the person must authorise again.";
export const UNCLAIMED_REVOKE_FAILED_MESSAGE =
  "An unclaimed provider connection could not be revoked; the next sweep retries it.";
export const UNCLAIMED_REVOKED_MESSAGE =
  "A provider connection that no account claimed within 24 hours was revoked and its tokens erased.";

// ---------------------------------------------------------------------------
// OAuth start
// ---------------------------------------------------------------------------

export type StartOAuthOutcome =
  | { outcome: "started"; authorizationUrl: string; expiresAt: string }
  | {
      outcome: "refused";
      code:
        | "PROVIDER_UNKNOWN"
        | "PROVIDER_NOT_REGISTRABLE"
        | "AUTH_MODE_INVALID"
        | "PROVIDER_ADAPTER_UNAVAILABLE"
        | "SCOPES_NOT_PERMITTED"
        | "TOO_MANY_PENDING";
    };

/**
 * Who runs the flow: the person AND the session. A callback in another session
 * of the same person is refused, so an authorization started on one device
 * cannot be completed by a link opened on another.
 */
export type OAuthActor = { tenantUserId: string; sessionId: string };

export async function startOAuthGrant(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actor: OAuthActor,
  input: OAuthStartInput,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): Promise<StartOAuthOutcome> {
  const row = getProviderRow(input.provider);

  if (!row) return { outcome: "refused", code: "PROVIDER_UNKNOWN" };
  if (!row.registrable) {
    return { outcome: "refused", code: "PROVIDER_NOT_REGISTRABLE" };
  }
  if (!row.authModes.includes("oauth2")) {
    return { outcome: "refused", code: "AUTH_MODE_INVALID" };
  }

  const adapter = getChannelOAuthAdapter(input.provider, input.purpose);

  if (!adapter) {
    return { outcome: "refused", code: "PROVIDER_ADAPTER_UNAVAILABLE" };
  }

  // The scopes a client names are a request (Issue #1147): the connector's
  // declared policy decides, before any state or secret is written.
  // Whatever that policy says, a publishing authorization never asks for access
  // to messages or comments (ADR-0205).
  const conversationScopes =
    input.purpose === "publishing" ? conversationScopesOf(input.provider) : [];

  if (
    !channelOAuthScopesAcceptable(adapter, input.scopes) ||
    input.scopes.some((scope) => conversationScopes.includes(scope))
  ) {
    return { outcome: "refused", code: "SCOPES_NOT_PERMITTED" };
  }

  // No declared `APP_URL` = no callback this deployment can honestly name:
  // refused before anything is written (#1215 L7). Same code as a missing
  // adapter: the flow cannot be run here.
  const redirectUri = resolveChannelOAuthRedirectUri(env);

  if (redirectUri === null) {
    return { outcome: "refused", code: "PROVIDER_ADAPTER_UNAVAILABLE" };
  }

  await sweepExpiredOAuthStates(tx, store, tenantId, now);
  await sweepUnclaimedConnections(tx, store, tenantId, now);

  const pending = (await tx`
    SELECT count(*)::int AS pending FROM awcms_channel_oauth_states
    WHERE tenant_id = ${tenantId} AND initiated_by = ${actor.tenantUserId}
      AND consumed_at IS NULL AND expires_at > ${now}
  `) as { pending: number }[];

  if (pending[0]!.pending >= MAX_PENDING_STATES_PER_PERSON) {
    return { outcome: "refused", code: "TOO_MANY_PENDING" };
  }

  const rawState = generateOAuthState();
  let codeChallenge: string | null = null;
  let pkceSecretId: string | null = null;

  if (adapter.supportsPkce) {
    const verifier = generatePkceVerifier();

    codeChallenge = computePkceChallengeS256(verifier);
    pkceSecretId = (
      await store.put(tx, {
        tenantId,
        purpose: "oauth_pkce_verifier",
        plaintext: verifier,
        createdBy: actor.tenantUserId
      })
    ).secretId;
  }

  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_SECONDS * 1000);
  const scope = input.businessScope;

  await tx`
    INSERT INTO awcms_channel_oauth_states
      (tenant_id, provider, purpose, state_hash, initiated_by,
       initiated_session_id, pkce_secret_id, redirect_uri_hash,
       requested_scopes, business_scope_type, business_scope_id, expires_at)
    VALUES (${tenantId}, ${input.provider}, ${input.purpose},
            ${hashOAuthState(rawState)}, ${actor.tenantUserId},
            ${actor.sessionId}, ${pkceSecretId},
            ${publicValueDigest(redirectUri)}, ${input.scopes}, ${scope?.type ?? null}, ${scope?.id ?? null},
            ${expiresAt})
  `;

  return {
    outcome: "started",
    authorizationUrl: adapter.buildAuthorizationUrl({
      state: buildOAuthStateParam(tenantId, rawState),
      codeChallenge,
      redirectUri,
      scopes: input.scopes
    }),
    expiresAt: expiresAt.toISOString()
  };
}

// ---------------------------------------------------------------------------
// OAuth callback
// ---------------------------------------------------------------------------

export type CallbackOutcome =
  | { outcome: "handed_off"; connectionId: string }
  | { outcome: "denied_by_provider" }
  | { outcome: "refused"; code: "STATE_INVALID" };

/**
 * Verifies the callback and leaves the durable hand-off (a `pending`
 * connection holding the encrypted authorisation code). It does NOT exchange the
 * code: that is provider I/O and runs outside this transaction.
 */
export async function completeOAuthCallback(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actor: OAuthActor,
  input: { stateParam: string; code: string | null; providerError: boolean },
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): Promise<CallbackOutcome> {
  const invalid: CallbackOutcome = {
    outcome: "refused",
    code: "STATE_INVALID"
  };
  const parsed = parseOAuthStateParam(input.stateParam);
  const declaredRedirectUri = resolveChannelOAuthRedirectUri(env);

  if (
    !parsed ||
    parsed.tenantId.toLowerCase() !== tenantId.toLowerCase() ||
    declaredRedirectUri === null
  ) {
    return invalid;
  }

  const rows = (await tx`
    SELECT id, provider, purpose, initiated_by, initiated_session_id,
           pkce_secret_id, redirect_uri_hash, requested_scopes, business_scope_type, business_scope_id,
           consumed_at, expires_at
    FROM awcms_channel_oauth_states
    WHERE tenant_id = ${tenantId} AND state_hash = ${hashOAuthState(parsed.token)}
    FOR UPDATE
  `) as {
    id: string;
    provider: string;
    purpose: ConnectionPurpose;
    initiated_by: string;
    initiated_session_id: string | null;
    pkce_secret_id: string | null;
    redirect_uri_hash: string;
    requested_scopes: string[];
    business_scope_type: string | null;
    business_scope_id: string | null;
    consumed_at: Date | null;
    expires_at: Date;
  }[];

  const state = rows[0];

  if (
    !state ||
    state.consumed_at !== null ||
    state.expires_at.getTime() <= now.getTime() ||
    state.initiated_by !== actor.tenantUserId ||
    // NULL is refused too: a state written before sql/1110, or by an instance of
    // the previous release, names no session. The person starts again.
    state.initiated_session_id !== actor.sessionId ||
    // The deployment's callback URI must be the one the flow was started with.
    state.redirect_uri_hash !== publicValueDigest(declaredRedirectUri)
  ) {
    return invalid;
  }

  // Single use: compare-and-swap, so two callbacks racing on one state have one winner.
  const consumed = (await tx`
    UPDATE awcms_channel_oauth_states SET consumed_at = ${now}
    WHERE tenant_id = ${tenantId} AND id = ${state.id} AND consumed_at IS NULL
    RETURNING id
  `) as unknown[];

  if (consumed.length === 0) return invalid;

  if (input.providerError || !input.code) {
    if (state.pkce_secret_id) {
      await store.remove(tx, tenantId, state.pkce_secret_id);
    }

    return { outcome: "denied_by_provider" };
  }

  const code = await store.put(tx, {
    tenantId,
    purpose: "oauth_authorization_code",
    plaintext: input.code,
    createdBy: actor.tenantUserId
  });
  const created = (await tx`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, purpose, auth_mode, grant_state,
       redirect_uri_hash, oauth_state_id, pending_code_secret_id, connected_by,
       business_scope_type, business_scope_id)
    VALUES (${tenantId}, ${state.provider}, ${state.purpose}, 'oauth2',
            'pending', ${state.redirect_uri_hash}, ${state.id},
            ${code.secretId}, ${actor.tenantUserId}, ${state.business_scope_type},
            ${state.business_scope_id})
    RETURNING id
  `) as { id: string }[];

  return { outcome: "handed_off", connectionId: created[0]!.id };
}

// ---------------------------------------------------------------------------
// Grant activation / failure (called by the connector's exchange job)
// ---------------------------------------------------------------------------

export type GrantTokens = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  refreshExpiresAt: Date | null;
  grantedScopes: string[];
  /**
   * The subject the provider named for this grant (Issue #2010). Non-null on
   * review of PR #2060: a null here skipped the binding silently, which is the
   * squat the issue closes. See `channel-token-exchange.ts` for the provider
   * caveat the next exchanger must read.
   */
  externalSubjectId: string;
};

export type ActivateGrantOutcome =
  | { outcome: "activated" }
  | { outcome: "not_found" }
  | { outcome: "refused"; code: "GRANT_STATE_INVALID" };

async function eraseHandoffSecrets(
  tx: Bun.SQL,
  store: Pick<SecretStorePort, "remove">,
  tenantId: string,
  connectionId: string
): Promise<void> {
  const rows = (await tx`
    SELECT c.pending_code_secret_id, s.pkce_secret_id
    FROM awcms_channel_provider_connections AS c
    LEFT JOIN awcms_channel_oauth_states AS s
      ON s.tenant_id = c.tenant_id AND s.id = c.oauth_state_id
    WHERE c.tenant_id = ${tenantId} AND c.id = ${connectionId}
  `) as {
    pending_code_secret_id: string | null;
    pkce_secret_id: string | null;
  }[];
  const row = rows[0];

  if (!row) return;

  // Delete FIRST, while the pending connection still references the row: the
  // token role (`awcms_social_token`, sql/479) sees, and so may delete, a code
  // or verifier only through that reference. Both references clear themselves
  // (ON DELETE SET NULL: sql/478 for the code, sql/318 for the verifier), so
  // the reference never outlives the ciphertext and the ciphertext never
  // outlives the reference under any role.
  if (row.pending_code_secret_id) {
    await store.remove(tx, tenantId, row.pending_code_secret_id);
  }

  if (row.pkce_secret_id) {
    await store.remove(tx, tenantId, row.pkce_secret_id);
  }
}

export async function activateConnectionGrant(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  connectionId: string,
  grant: GrantTokens,
  now: Date
): Promise<ActivateGrantOutcome> {
  const current = await fetchConnection(tx, tenantId, connectionId, {
    lock: true
  });

  if (!current) return { outcome: "not_found" };
  if (current.grantState !== "pending") {
    return { outcome: "refused", code: "GRANT_STATE_INVALID" };
  }

  // Issue #2010 (audit M1 of PR #1952): the connection is bound to the subject
  // the provider named, BEFORE the activation below moves it out of `pending`.
  // The write goes through the reviewed definer of sql/999 because
  // `awcms_social_token` holds no UPDATE of `external_subject_id` on purpose
  // (sql/478: the unclaimed sweep rests on that column).
  //
  // The subject is NOT nullable (review of PR #2060), so there is no path that
  // skips this quietly: an unbound grant is exactly the claim-squat this
  // closes. The two non-binding answers are different things, and conflating
  // them is how the gate would fail either open or closed:
  //
  // - `NOT_BINDABLE`: no pending connection of this tenant with this id. The
  //   grant must NOT be activated.
  // - `NOT_APPLICABLE`: the connection is fine, but its provider's subject is
  //   not its account (sql/999 explains which, and why), so there is nothing to
  //   bind and the activation carries on exactly as before this issue.
  //
  // The provider is checked HERE TOO, and the two checks are not redundant in
  // the way they look. This one only avoids calling a definer that has nothing
  // to do -- and with it, avoids demanding EXECUTE on that definer from every
  // caller that activates a connection of the five providers it does not bind.
  // The definer's own check is the BOUNDARY: this function is application code
  // and is never one. Both lists have to agree, so
  // `channel-accounts-connection-subject-gate.test.ts` reads the provider out
  // of sql/999 and compares it with the constant below; neither can be widened
  // alone.
  if (SUBJECT_IS_ACCOUNT_PROVIDERS.has(current.provider)) {
    const bound = (await tx`
      SELECT awcms_channel_connection_bind_subject(
        ${tenantId}::uuid, ${connectionId}::uuid, ${grant.externalSubjectId}
      ) AS outcome
    `) as { outcome: string }[];

    // Practically unreachable, and KEPT (Issue #2063 item 3): the `pending`
    // check above already refused, so reaching this means the row changed
    // between that read and this call -- or that someone made the definer
    // stricter than this caller knows. Both are reasons to refuse rather than
    // to activate, and deleting the branch would turn an unexpected answer
    // into a silent success. It costs one comparison.
    //
    // A refusal here leaves the hand-off secrets in place and the connection
    // `pending`, for the unclaimed sweep. The definer's RAISE paths (22023,
    // 23514) roll the whole transaction back instead, so they write no audit
    // row at all; Instagram cannot reach them, because its exchanger's own
    // subject regex is a subset of the column CHECK, but a provider admitted
    // later is not covered by that argument.
    if (bound[0]?.outcome === "NOT_BINDABLE") {
      return { outcome: "refused", code: "GRANT_STATE_INVALID" };
    }
  }

  await eraseHandoffSecrets(tx, store, tenantId, connectionId);

  const access = await store.put(tx, {
    tenantId,
    purpose: "provider_access_token",
    plaintext: grant.accessToken,
    createdBy: null
  });
  const refresh = grant.refreshToken
    ? await store.put(tx, {
        tenantId,
        purpose: "provider_refresh_token",
        plaintext: grant.refreshToken,
        createdBy: null
      })
    : null;
  const scopes = [...new Set(grant.grantedScopes)].sort();

  await tx`
    UPDATE awcms_channel_provider_connections
    SET grant_state = 'active', access_secret_id = ${access.secretId},
        refresh_secret_id = ${refresh?.secretId ?? null},
        granted_scopes = ${scopes}, scope_list_hash = ${publicValueDigest(scopes.join(" "))},
        issued_at = ${now}, expires_at = ${grant.expiresAt},
        refresh_expires_at = ${grant.refreshExpiresAt},
        refresh_failure_count = 0, refresh_lease_until = NULL,
        updated_at = now(), version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
  `;

  return { outcome: "activated" };
}

/** The exchange failed (invalid code, provider refusal): the hand-off is erased and the grant is `failed`. */
export async function failConnectionGrant(
  tx: Bun.SQL,
  store: Pick<SecretStorePort, "remove">,
  tenantId: string,
  connectionId: string
): Promise<boolean> {
  const current = await fetchConnection(tx, tenantId, connectionId, {
    lock: true
  });

  if (!current || current.grantState !== "pending") return false;

  await eraseHandoffSecrets(tx, store, tenantId, connectionId);
  await tx`
    UPDATE awcms_channel_provider_connections
    SET grant_state = 'failed', updated_at = now(), version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
  `;

  return true;
}

// ---------------------------------------------------------------------------
// The token-exchange job (ADR-0174 slice S2): claim, derive, close
// ---------------------------------------------------------------------------

/** At most this many Page connections are derived from one grant; mirrors the sql/482 guard. */
export const MAX_DERIVED_CONNECTIONS_PER_GRANT = 50;

/** A hand-off claimed for exchange: its code and verifier now exist only in this object. */
export type ClaimedHandoff = {
  connectionId: string;
  provider: string;
  purpose: ConnectionPurpose;
  code: string;
  codeVerifier: string | null;
  requestedScopes: string[];
};

export type ClaimOutcome =
  | { outcome: "claimed"; handoff: ClaimedHandoff }
  | { outcome: "unreadable"; connectionId: string; provider: string }
  | { outcome: "none" };

/**
 * Claims the OLDEST unclaimed hand-off of one of `targets` (a provider AND the
 * purpose its exchanger serves) for ONE tenant:
 * locks it (`SKIP LOCKED`, so concurrent runners take different rows), decrypts
 * the authorisation code and the PKCE verifier, and DELETES both ciphertexts
 * in this transaction through {@link eraseHandoffSecrets}. After commit the
 * code exists only in the returned object: a code is handed to a provider at
 * most once, whatever happens next (ADR-0174 section 2, "never repeats the
 * exchange with the same code"). The selection names only rows it will claim
 * (a claimed row has no code and leaves the filter), oldest first, so none
 * starves behind a batch limit.
 *
 * A hand-off whose ciphertext cannot be read (a retired key, a damaged row) is
 * failed here, hand-off erased, and reported as `unreadable`: it must not block
 * the queue. A missing key ring is not that case and throws.
 */
export async function claimNextHandoff(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  targets: readonly { provider: string; purpose: ConnectionPurpose }[]
): Promise<ClaimOutcome> {
  if (targets.length === 0) return { outcome: "none" };

  const rows = (await tx`
    SELECT c.id, c.provider, c.purpose, c.pending_code_secret_id,
           s.pkce_secret_id, s.requested_scopes
    FROM awcms_channel_provider_connections AS c
    JOIN unnest(
      ${tx.array(
        targets.map((target) => target.provider),
        "text"
      )}::text[],
      ${tx.array(
        targets.map((target) => target.purpose),
        "text"
      )}::text[]
    ) AS t(provider, purpose)
      ON t.provider = c.provider AND t.purpose = c.purpose
    LEFT JOIN awcms_channel_oauth_states AS s
      ON s.tenant_id = c.tenant_id AND s.id = c.oauth_state_id
    WHERE c.tenant_id = ${tenantId}
      AND c.grant_state = 'pending'
      AND c.auth_mode = 'oauth2'
      AND c.pending_code_secret_id IS NOT NULL
    ORDER BY c.created_at, c.id
    LIMIT 1
    FOR UPDATE OF c SKIP LOCKED
  `) as {
    id: string;
    provider: string;
    purpose: ConnectionPurpose;
    pending_code_secret_id: string;
    pkce_secret_id: string | null;
    requested_scopes: string[] | null;
  }[];
  const row = rows[0];

  if (!row) return { outcome: "none" };

  let code: string;
  let codeVerifier: string | null = null;

  try {
    code = await store.resolve(tx, {
      tenantId,
      secretId: row.pending_code_secret_id,
      purpose: "oauth_authorization_code"
    });

    if (row.pkce_secret_id) {
      codeVerifier = await store.resolve(tx, {
        tenantId,
        secretId: row.pkce_secret_id,
        purpose: "oauth_pkce_verifier"
      });
    }
  } catch (error) {
    // tx-swallow-ok: only a SecretStoreError is kept, and it is raised by the
    // store in JS after its SELECT succeeded (no row, or a ciphertext that does
    // not authenticate): no database error, the transaction is healthy. Any
    // other error, a database one included, is rethrown below.
    if (
      error instanceof SecretStoreError &&
      error.code !== "KEY_RING_UNAVAILABLE"
    ) {
      await failConnectionGrant(tx, store, tenantId, row.id);

      return {
        outcome: "unreadable",
        connectionId: row.id,
        provider: row.provider
      };
    }

    throw error;
  }

  await eraseHandoffSecrets(tx, store, tenantId, row.id);

  return {
    outcome: "claimed",
    handoff: {
      connectionId: row.id,
      provider: row.provider,
      purpose: row.purpose,
      code,
      codeVerifier,
      requestedScopes: row.requested_scopes ?? []
    }
  };
}

/**
 * Fails the hand-offs a crashed run claimed and never finished (`pending`
 * with the code already gone). The exchange job holds a run-wide advisory
 * lock, so while it runs no other run is mid-exchange: every such row is an
 * orphan, and its code was consumed, so it can never be exchanged. Bounded,
 * oldest first.
 */
export async function failOrphanedClaims(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  limit = 50
): Promise<{ connectionId: string; provider: string }[]> {
  const rows = (await tx`
    SELECT id, provider FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId}
      AND grant_state = 'pending'
      AND auth_mode = 'oauth2'
      AND pending_code_secret_id IS NULL
      AND provider = ANY(${tx.array([...SOCIAL_TOKEN_PROVIDERS], "text")})
    ORDER BY created_at, id
    LIMIT ${limit}
    FOR UPDATE SKIP LOCKED
  `) as { id: string; provider: string }[];
  const failed: { connectionId: string; provider: string }[] = [];

  for (const row of rows) {
    if (await failConnectionGrant(tx, store, tenantId, row.id)) {
      failed.push({ connectionId: row.id, provider: row.provider });
    }
  }

  return failed;
}

/** One Page (or other subject) and the least-privilege token derived for it. */
export type DerivedSubjectToken = {
  externalSubjectId: string;
  accessToken: string;
  expiresAt: Date | null;
};

export type DeriveOutcome =
  | { outcome: "derived"; connectionIds: string[] }
  | { outcome: "not_found" }
  | { outcome: "refused"; code: "GRANT_STATE_INVALID" | "NO_SUBJECTS" };

/**
 * ADR-0174 section 2, owner decision Q3 (a): ONE connection per Page. For a
 * CLAIMED hand-off (pending, code already erased), stores each Page token as
 * a new `provider_access_token` and inserts one `active` connection naming the
 * Page, carrying the grant's tenant, provider, purpose, state, person and business
 * scope; then closes the hand-off (`revoked`). The user token is not a
 * parameter: it never reaches this function or any row (Q2 (a)).
 *
 * Duplicate subjects are folded; more than
 * {@link MAX_DERIVED_CONNECTIONS_PER_GRANT} is refused by the database. Scopes
 * are recorded only where the person was asked for them (the provider may
 * report earlier grants as well): the database refuses anything wider.
 */
export async function deriveConnectionsFromGrant(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  handoffId: string,
  subjects: readonly DerivedSubjectToken[],
  grantedScopes: readonly string[],
  now: Date
): Promise<DeriveOutcome> {
  const rows = (await tx`
    SELECT c.provider, c.purpose, c.grant_state, c.pending_code_secret_id,
           c.oauth_state_id, c.connected_by, c.business_scope_type,
           c.business_scope_id, s.requested_scopes
    FROM awcms_channel_provider_connections AS c
    LEFT JOIN awcms_channel_oauth_states AS s
      ON s.tenant_id = c.tenant_id AND s.id = c.oauth_state_id
    WHERE c.tenant_id = ${tenantId} AND c.id = ${handoffId}
    FOR UPDATE OF c
  `) as {
    provider: string;
    purpose: ConnectionPurpose;
    grant_state: ChannelGrantState;
    pending_code_secret_id: string | null;
    oauth_state_id: string | null;
    connected_by: string | null;
    business_scope_type: string | null;
    business_scope_id: string | null;
    requested_scopes: string[] | null;
  }[];
  const handoff = rows[0];

  if (!handoff) return { outcome: "not_found" };
  if (
    handoff.grant_state !== "pending" ||
    handoff.pending_code_secret_id !== null ||
    handoff.oauth_state_id === null
  ) {
    return { outcome: "refused", code: "GRANT_STATE_INVALID" };
  }

  const unique = new Map<string, DerivedSubjectToken>();

  for (const subject of subjects) {
    if (!unique.has(subject.externalSubjectId)) {
      unique.set(subject.externalSubjectId, subject);
    }
  }

  if (unique.size === 0) return { outcome: "refused", code: "NO_SUBJECTS" };

  const requested = new Set(handoff.requested_scopes ?? []);
  const scopes = [...new Set(grantedScopes)]
    .filter((scope) => requested.has(scope))
    .sort();
  const scopeHash = publicValueDigest(scopes.join(" "));
  const connectionIds: string[] = [];

  for (const subject of unique.values()) {
    const access = await store.put(tx, {
      tenantId,
      purpose: "provider_access_token",
      plaintext: subject.accessToken,
      createdBy: null
    });
    const created = (await tx`
      INSERT INTO awcms_channel_provider_connections
        (tenant_id, provider, purpose, auth_mode, grant_state, granted_scopes,
         scope_list_hash, issued_at, expires_at, access_secret_id,
         oauth_state_id, connected_by, business_scope_type,
         business_scope_id, external_subject_id)
      VALUES (${tenantId}, ${handoff.provider}, ${handoff.purpose}, 'oauth2',
              'active', ${scopes}, ${scopeHash}, ${now}, ${subject.expiresAt}, ${access.secretId},
              ${handoff.oauth_state_id}, ${handoff.connected_by},
              ${handoff.business_scope_type}, ${handoff.business_scope_id},
              ${subject.externalSubjectId})
      RETURNING id
    `) as { id: string }[];

    connectionIds.push(created[0]!.id);
  }

  await tx`
    UPDATE awcms_channel_provider_connections
    SET grant_state = 'revoked', revoked_at = now(),
        refresh_lease_until = NULL, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${handoffId}
  `;

  return { outcome: "derived", connectionIds };
}

/**
 * The audit row of one exchange outcome (ADR-0174 section 4): `info` when the
 * hand-off became connections, `warning` when it failed. Closed values only:
 * the provider, a code of the caller's closed vocabulary, a count. Never a
 * token, a code from the provider or provider text (sql/482 refuses them).
 */
export async function recordExchangeOutcome(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    connectionId: string;
    provider: string;
    correlationId?: string;
  } & (
    | { completed: true; derivedConnections: number }
    | { completed: false; code: string }
  )
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    moduleKey: "channel_accounts",
    action: input.completed
      ? "channel_accounts.connection.exchange_completed"
      : "channel_accounts.connection.exchange_failed",
    resourceType: "channel_provider_connection",
    resourceId: input.connectionId,
    severity: input.completed ? "info" : "warning",
    message: input.completed
      ? EXCHANGE_COMPLETED_MESSAGE
      : EXCHANGE_FAILED_MESSAGE,
    attributes: input.completed
      ? {
          provider: input.provider,
          derivedConnections: input.derivedConnections
        }
      : { provider: input.provider, code: input.code },
    correlationId: input.correlationId
  });
}

/** The audit messages of a refresh outcome, byte for byte (sql/670). */
export const REFRESH_FAILED_MESSAGE =
  "A provider connection token refresh failed; the next attempt follows after the retry interval.";
export const REAUTHORISATION_REQUIRED_MESSAGE =
  "A provider connection could not be refreshed and is no longer usable; the person must authorise again.";

/**
 * The audit row of a refresh that did not succeed (ADR-0174 section 4): a
 * `warning` either way, `refresh_failed` while it will be retried and
 * `reauthorisation_required` when the grant ended. Closed values only (the
 * provider and a code of the refresher's closed vocabulary): never a token or
 * provider text, which sql/670 refuses. A routine success is not audited (a
 * short-lived provider would write a row per connection per hour); it is the
 * job's own summary line.
 */
export async function recordRefreshOutcome(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    connectionId: string;
    provider: string;
    code: string;
    reauthorisationRequired: boolean;
    correlationId?: string;
  }
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    moduleKey: "channel_accounts",
    action: input.reauthorisationRequired
      ? "channel_accounts.connection.reauthorisation_required"
      : "channel_accounts.connection.refresh_failed",
    resourceType: "channel_provider_connection",
    resourceId: input.connectionId,
    severity: "warning",
    message: input.reauthorisationRequired
      ? REAUTHORISATION_REQUIRED_MESSAGE
      : REFRESH_FAILED_MESSAGE,
    attributes: { provider: input.provider, code: input.code },
    correlationId: input.correlationId
  });
}

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

export type RevokeOutcome =
  | {
      outcome: "revoked";
      accountsRevoked: number;
      webhookSubscriptionsEnded: number;
    }
  | { outcome: "not_found" }
  | { outcome: "refused"; code: "GRANT_STATE_INVALID" };

/**
 * Revocation: the grant is `revoked` (terminal, trigger-enforced), every
 * credential reference it held is cleared and its ciphertext deleted, and the
 * accounts bound to it become `revoked` too, so nothing can use the old grant on
 * the next claim. Provider-side revocation (calling the provider's revoke
 * endpoint) is the connector's job; this is the half that must not depend on it.
 */
export async function revokeConnection(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  connectionId: string
): Promise<RevokeOutcome> {
  const rows = (await tx`
    SELECT grant_state, access_secret_id, refresh_secret_id,
           pending_code_secret_id, oauth_state_id
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
    FOR UPDATE
  `) as {
    grant_state: ChannelGrantState;
    access_secret_id: string | null;
    refresh_secret_id: string | null;
    pending_code_secret_id: string | null;
    oauth_state_id: string | null;
  }[];
  const row = rows[0];

  if (!row) return { outcome: "not_found" };
  if (row.grant_state === "revoked") {
    return { outcome: "refused", code: "GRANT_STATE_INVALID" };
  }

  const pkce = row.oauth_state_id
    ? ((
        (await tx`
        SELECT pkce_secret_id FROM awcms_channel_oauth_states
        WHERE tenant_id = ${tenantId} AND id = ${row.oauth_state_id}
      `) as { pkce_secret_id: string | null }[]
      )[0]?.pkce_secret_id ?? null)
    : null;

  await tx`
    UPDATE awcms_channel_provider_connections
    SET grant_state = 'revoked', revoked_at = now(),
        access_secret_id = NULL, refresh_secret_id = NULL,
        pending_code_secret_id = NULL, refresh_lease_until = NULL,
        updated_at = now(), version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
  `;

  for (const secretId of [
    row.access_secret_id,
    row.refresh_secret_id,
    row.pending_code_secret_id,
    pkce
  ]) {
    if (secretId) await store.remove(tx, tenantId, secretId);
  }

  // In id order, as every path that ends several accounts locks them.
  await tx`
    SELECT id FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}
      AND deleted_at IS NULL AND status <> 'revoked'
    ORDER BY id
    FOR UPDATE
  `;

  const accounts = (await tx`
    UPDATE awcms_channel_accounts
    SET status = 'revoked', status_reason = 'CONNECTION_REVOKED',
        revoked_at = now(), connected_at = NULL, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}
      AND deleted_at IS NULL AND status <> 'revoked'
    RETURNING id
  `) as { id: string }[];

  // An account that ended receives nothing more: its webhook subscriptions end
  // as they do on a disconnect, app secret included (Issue #2332).
  const webhookSubscriptionsEnded = await revokeAccountsWebhookSubscriptions(
    tx,
    store,
    tenantId,
    accounts.map((account) => account.id)
  );

  return {
    outcome: "revoked",
    accountsRevoked: accounts.length,
    webhookSubscriptionsEnded
  };
}

// ---------------------------------------------------------------------------
// Refresh lease (T12): one winner per attempt, bounded backoff on failure
// ---------------------------------------------------------------------------

export type LeaseOutcome =
  { acquired: true; leaseVersion: number } | { acquired: false };

/**
 * Takes the refresh lease with a compare-and-set on the connection row. Of N
 * concurrent callers exactly one gets `acquired: true` and may call the
 * provider; the rest see zero rows and do not. A crashed holder's lease expires
 * after {@link REFRESH_LEASE_SECONDS}, and a failed refresh pushes the lease out
 * by a bounded exponential backoff, so a provider outage is not a retry storm.
 */
export async function acquireRefreshLease(
  tx: Bun.SQL,
  tenantId: string,
  connectionId: string,
  now: Date,
  /** The lease length; the scheduled job sizes it to its attempt budget (issue #1778, L5). */
  leaseSeconds: number = REFRESH_LEASE_SECONDS
): Promise<LeaseOutcome> {
  const leaseUntil = new Date(now.getTime() + leaseSeconds * 1000);
  const rows = (await tx`
    UPDATE awcms_channel_provider_connections
    SET refresh_lease_until = ${leaseUntil}, version = version + 1,
        updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
      AND grant_state = 'active'
      AND (refresh_lease_until IS NULL OR refresh_lease_until <= ${now})
    RETURNING version
  `) as { version: number }[];

  return rows.length === 0
    ? { acquired: false }
    : { acquired: true, leaseVersion: rows[0]!.version };
}

export type CompleteRefreshOutcome =
  { outcome: "refreshed" } | { outcome: "lease_lost" };

/**
 * Stores the refreshed tokens, but only for the holder of the lease it took
 * (its version must still be current).
 *
 * ## The swap (ADR-0174 section 4, slice S3)
 *
 * The new access token (and the provider's ROTATED refresh token, when there
 * is one) is INSERTED as a new secret, then ONE statement repoints the
 * connection at it and deletes the old ciphertext. Never an in-place overwrite:
 * the token role has no UPDATE on `awcms_channel_secrets` (an overwrite would
 * let it rewrite any visible token), and never "repoint, then delete": once the
 * pointer moved, the delete policy no longer sees the old row through it, so it
 * would be orphaned. One statement (a writable CTE) keeps the old token visible
 * to the delete through the pointer the same statement moves, and the foreign
 * key is checked at the end of the statement (the technique of
 * {@link revokeUnclaimedConnection}). The new refresh token exists before the
 * old one is deleted, in the same transaction, so a crash never leaves the
 * connection without a usable refresh token on our side.
 *
 * The same statement runs for `awcms_app` and for `awcms_social_token`
 * (sql/670 bounds the role's pointer moves to exactly this shape). A stale
 * lease stores nothing: the version check comes before any insert.
 */
export async function completeRefresh(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  connectionId: string,
  leaseVersion: number,
  tokens: {
    accessToken: string;
    refreshToken: string | null;
    /** Of a ROTATED refresh token only; absent = the provider did not say. */
    refreshExpiresAt?: Date | null;
    expiresAt: Date | null;
  }
): Promise<CompleteRefreshOutcome> {
  const held = (await tx`
    SELECT access_secret_id, refresh_secret_id, refresh_expires_at
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
      AND grant_state = 'active' AND version = ${leaseVersion}
      AND refresh_lease_until IS NOT NULL
    FOR UPDATE
  `) as {
    access_secret_id: string | null;
    refresh_secret_id: string | null;
    refresh_expires_at: Date | null;
  }[];
  const row = held[0];

  if (!row) return { outcome: "lease_lost" };

  const access = await store.put(tx, {
    tenantId,
    purpose: "provider_access_token",
    plaintext: tokens.accessToken,
    createdBy: null
  });
  const rotated = tokens.refreshToken
    ? await store.put(tx, {
        tenantId,
        purpose: "provider_refresh_token",
        plaintext: tokens.refreshToken,
        createdBy: null
      })
    : null;
  const replaced = [
    row.access_secret_id,
    rotated ? row.refresh_secret_id : null
  ].filter((id): id is string => id !== null);
  const swapped = (await tx`
    WITH moved AS (
      UPDATE awcms_channel_provider_connections
      SET access_secret_id = ${access.secretId},
          refresh_secret_id = ${rotated?.secretId ?? row.refresh_secret_id},
          refresh_expires_at = ${
            rotated && tokens.refreshExpiresAt !== undefined
              ? tokens.refreshExpiresAt
              : row.refresh_expires_at
          },
          expires_at = ${tokens.expiresAt},
          refresh_lease_until = NULL, refresh_failure_count = 0,
          version = version + 1, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${connectionId}
        AND grant_state = 'active' AND version = ${leaseVersion}
        AND refresh_lease_until IS NOT NULL
      RETURNING 1
    ), erased AS (
      DELETE FROM awcms_channel_secrets
      WHERE tenant_id = ${tenantId}
        AND id = ANY(${tx.array(replaced, "uuid")})
        AND EXISTS (SELECT 1 FROM moved)
      RETURNING id
    )
    SELECT (SELECT count(*)::int FROM moved) AS moved,
           (SELECT count(*)::int FROM erased) AS erased
  `) as { moved: number; erased: number }[];

  // Every replaced token must be gone with the move. A mismatch means a token
  // this caller could not see: refuse (the transaction rolls back, the lease
  // stays and expires on its own) rather than leave ciphertext behind or
  // point at a token whose predecessor survived.
  if (swapped[0]?.moved !== 1 || swapped[0]?.erased !== replaced.length) {
    throw new Error(
      "channel_accounts: a refreshed connection could not be swapped with its old tokens erased"
    );
  }

  return { outcome: "refreshed" };
}

/**
 * Erases the tokens of conversation grants that ended (ADR-0205): nothing may
 * use them again, a person has to authorize anew. ONE statement moves both
 * pointers and deletes both rows, as in {@link completeRefresh}: the delete
 * policy of the token role sees a secret only through the pointer. The guard of
 * sql/1111 admits exactly this change of an ended grant. A `publishing` grant
 * keeps its tokens, as before.
 */
export async function eraseEndedConversationGrants(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<number> {
  const rows = (await tx`
    WITH due AS (
      SELECT id, access_secret_id, refresh_secret_id
      FROM awcms_channel_provider_connections
      WHERE tenant_id = ${tenantId}
        AND purpose = 'conversation' AND grant_state = 'expired'
        AND (access_secret_id IS NOT NULL OR refresh_secret_id IS NOT NULL)
      ORDER BY id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ), moved AS (
      UPDATE awcms_channel_provider_connections AS c
      SET access_secret_id = NULL, refresh_secret_id = NULL,
          version = c.version + 1, updated_at = now()
      FROM due
      WHERE c.tenant_id = ${tenantId} AND c.id = due.id
      RETURNING c.id
    ), erased AS (
      DELETE FROM awcms_channel_secrets AS s
      USING due
      WHERE s.tenant_id = ${tenantId}
        AND s.id IN (due.access_secret_id, due.refresh_secret_id)
        AND EXISTS (SELECT 1 FROM moved WHERE moved.id = due.id)
      RETURNING s.id
    )
    SELECT (SELECT count(*)::int FROM moved) AS moved,
           (SELECT count(*)::int FROM erased) AS erased,
           (SELECT count(access_secret_id)::int + count(refresh_secret_id)::int
            FROM due) AS held
  `) as { moved: number; erased: number; held: number }[];
  const done = rows[0]!;

  // A token this caller could not delete must not lose its pointer: it would
  // stay behind with nothing that names it.
  if (done.erased !== done.held) {
    throw new Error(
      "channel_accounts: the tokens of an ended grant could not all be erased"
    );
  }

  return done.moved;
}

export type FailRefreshOutcome =
  | { outcome: "backoff"; retryAfterSeconds: number }
  | { outcome: "expired" }
  | { outcome: "lease_lost" };

/**
 * A failed refresh. `permanent` (the provider says the grant is invalid or
 * revoked) or too many failures end the grant (`expired`) and, by default,
 * degrade its accounts, which stops sends; otherwise the lease is pushed out
 * by a bounded exponential backoff. No path retries immediately.
 *
 * `options` is how the scheduled token job (ADR-0174 slice S3) uses the same
 * function under the token role, which has no account write:
 * `degradeAccounts: false` leaves the accounts alone (the dispatcher already
 * refuses a grant that is not `active`); `retryAfterSeconds` fixes the delay
 * to the configured retry interval (owner decision Q7: hourly) instead of the
 * exponential one; `maxFailures` lets the grant survive as many attempts as
 * cover its refresh window instead of the default five.
 */
export async function failRefresh(
  tx: Bun.SQL,
  tenantId: string,
  connectionId: string,
  leaseVersion: number,
  options: {
    permanent: boolean;
    degradeAccounts?: boolean;
    retryAfterSeconds?: number;
    maxFailures?: number;
  },
  now: Date
): Promise<FailRefreshOutcome> {
  const rows = (await tx`
    SELECT refresh_failure_count FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
      AND grant_state = 'active' AND version = ${leaseVersion}
    FOR UPDATE
  `) as { refresh_failure_count: number }[];

  if (rows.length === 0) return { outcome: "lease_lost" };

  const failures = rows[0]!.refresh_failure_count + 1;

  if (
    options.permanent ||
    failures >= (options.maxFailures ?? MAX_REFRESH_FAILURES)
  ) {
    await tx`
      UPDATE awcms_channel_provider_connections
      SET grant_state = 'expired', refresh_lease_until = NULL,
          refresh_failure_count = ${failures}, version = version + 1,
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${connectionId}
    `;

    if (options.degradeAccounts ?? true) {
      await tx`
        UPDATE awcms_channel_accounts
        SET status = 'degraded', status_reason = 'TOKEN_REFRESH_FAILED',
            updated_at = now(), version = version + 1
        WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}
          AND deleted_at IS NULL AND status = 'connected'
      `;
    }

    return { outcome: "expired" };
  }

  const backoff =
    options.retryAfterSeconds ??
    Math.min(
      REFRESH_LEASE_SECONDS * 2 ** failures,
      MAX_REFRESH_BACKOFF_SECONDS
    );

  await tx`
    UPDATE awcms_channel_provider_connections
    SET refresh_lease_until = ${new Date(now.getTime() + backoff * 1000)},
        refresh_failure_count = ${failures}, version = version + 1,
        updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${connectionId}
  `;

  return { outcome: "backoff", retryAfterSeconds: backoff };
}
