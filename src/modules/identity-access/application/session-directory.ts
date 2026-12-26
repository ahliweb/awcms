/**
 * A person's own sessions — list and revoke (Gelombang 2 of #423).
 *
 * Both functions resolve the caller from the SESSION TOKEN HASH and act only on
 * rows belonging to the identity behind it. No `tenantUserId` is accepted, and
 * no caller can name one: that is what makes these endpoints self-service
 * rather than an unguarded admin surface with a friendly name.
 */

/** What a person may see about their own session. Never a token, never a raw IP or User-Agent. */
import { verifyPresentedCredential } from "../../../lib/auth/presented-credential";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  currentCredentialEpoch,
  sessionCredentialCurrent
} from "./session-credential-epoch";

export type OwnSessionSummary = {
  id: string;
  issuedAt: string;
  expiresAt: string;
  assuranceLevel: string;
  originAuth: string;
  /** Keyed pseudonym, or `null` when the deployment has no stable key (`sql/100`). */
  clientIpHash: string | null;
  userAgentSummary: string | null;
  /** True for the session this request is authenticated by. */
  current: boolean;
};

type SessionRow = {
  id: string;
  token_hash: string;
  issued_at: Date;
  expires_at: Date;
  assurance_level: string;
  origin_auth: string;
  client_ip_hash: string | null;
  user_agent_summary: string | null;
};

/**
 * Resolves the calling session's identity, or `null` when the token names no
 * live session.
 *
 * Returned as `null` rather than thrown so the route answers with the same
 * `401` it uses for a missing bearer — an endpoint that distinguished "expired"
 * from "unknown" would be a probe for session state.
 */
async function resolveCallerIdentity(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date
): Promise<string | null> {
  const rows = (await tx`
    SELECT s.identity_id FROM awcms_sessions s
    WHERE s.tenant_id = ${tenantId}
      AND s.token_hash = ${tokenHash}
      AND s.revoked_at IS NULL
      AND s.expires_at > ${now}
      AND ${sessionCredentialCurrent(tx)}
  `) as { identity_id: string }[];

  if (!rows[0]) return null;

  verifyPresentedCredential(tenantId, tokenHash);

  return rows[0].identity_id;
}

/** Live sessions for the caller's own identity, newest first. `null` when the caller has none. */
export async function listOwnSessions(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date
): Promise<OwnSessionSummary[] | null> {
  const identityId = await resolveCallerIdentity(tx, tenantId, tokenHash, now);

  if (!identityId) return null;

  const rows = (await tx`
    SELECT s.id, s.token_hash, s.issued_at, s.expires_at, s.assurance_level,
           s.origin_auth, s.client_ip_hash, s.user_agent_summary
    FROM awcms_sessions s
    WHERE s.tenant_id = ${tenantId}
      AND s.identity_id = ${identityId}
      AND s.revoked_at IS NULL
      AND s.expires_at > ${now}
      AND ${sessionCredentialCurrent(tx)}
    ORDER BY s.issued_at DESC
  `) as SessionRow[];

  return rows.map((row) => ({
    id: row.id,
    issuedAt: row.issued_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    assuranceLevel: row.assurance_level,
    originAuth: row.origin_auth,
    clientIpHash: row.client_ip_hash,
    userAgentSummary: row.user_agent_summary,
    // Compared here rather than returned as a hash: the token hash never leaves
    // this function, and a client that received it could replay it.
    current: row.token_hash === tokenHash
  }));
}

export type RevokeOwnSessionOutcome =
  | { outcome: "revoked" }
  /** Unknown id, someone else's session, already revoked, expired — one answer for all four. */
  | { outcome: "not_found" }
  /** Ending the session you are using is `POST /auth/logout`'s job. */
  | { outcome: "is_current" }
  | { outcome: "unauthenticated" };

/**
 * Revokes one of the caller's own sessions.
 *
 * The ownership test lives in the `WHERE` clause, not in a preceding `SELECT`
 * followed by a JS comparison: a check-then-act pair leaves a window, and more
 * importantly it tends to grow a branch that reports WHY it refused. Every
 * refusal here is one `not_found`, so the endpoint cannot be used to discover
 * whether a session id exists in another tenant or belongs to another person.
 *
 * The current session is refused separately and on purpose. Revoking it through
 * this route would leave the caller holding a dead cookie with no logout
 * bookkeeping — `POST /auth/logout` exists and does the rest.
 */
export async function revokeOwnSession(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  sessionId: string,
  now: Date
): Promise<RevokeOwnSessionOutcome> {
  const identityId = await resolveCallerIdentity(tx, tenantId, tokenHash, now);

  if (!identityId) return { outcome: "unauthenticated" };

  const current = (await tx`
    SELECT 1 FROM awcms_sessions
    WHERE tenant_id = ${tenantId} AND id = ${sessionId} AND token_hash = ${tokenHash}
  `) as unknown[];

  if (current.length > 0) return { outcome: "is_current" };

  const revoked = (await tx`
    UPDATE awcms_sessions
    SET revoked_at = ${now}
    WHERE tenant_id = ${tenantId}
      AND id = ${sessionId}
      AND identity_id = ${identityId}
      AND revoked_at IS NULL
      AND expires_at > ${now}
    RETURNING id
  `) as { id: string }[];

  return revoked.length > 0 ? { outcome: "revoked" } : { outcome: "not_found" };
}

/**
 * Re-stamps ONE session with the person's current credential epoch (#1035).
 *
 * Called by `changeOwnPassword` right after `setPrincipalCredential` bumped the
 * epoch: the bump ends every session of the person, including the one that made
 * the change, and that caller has just proved the old password. Narrow on
 * purpose - one token hash, only if it is still unrevoked - so it cannot be used
 * to resurrect anything else; the epoch it writes is the current one, never a
 * caller-chosen value.
 */
export async function restampOwnSessionAfterCredentialChange(
  tx: Bun.SQL,
  tenantId: string,
  identityId: string,
  tokenHash: string
): Promise<void> {
  await tx`
    UPDATE awcms_sessions
    SET credential_epoch = ${currentCredentialEpoch(tx, tenantId, identityId)}
    WHERE tenant_id = ${tenantId}
      AND identity_id = ${identityId}
      AND token_hash = ${tokenHash}
      AND revoked_at IS NULL
  `;
}

/** Audit action written by {@link revokeOtherOwnSessions} (#1643). */
export const SELF_REVOKED_ALL_AUDIT_ACTION = "own_sessions.revoked_all";

/** At most this many session ids are listed in one audit row; the count stays exact. */
const AUDITED_SESSION_ID_LIMIT = 100;

export type RevokeOtherOwnSessionsResult =
  { outcome: "revoked"; revokedCount: number } | { outcome: "unauthenticated" };

/**
 * "Sign me out everywhere else" — every live session of the caller's identity
 * except the one making the request.
 *
 * ## Why the current session is EXCLUDED rather than offered as a flag
 *
 * The program plan drafted this as `?exceptCurrent=true`, i.e. a caller-supplied
 * boolean. It ships without one. A parameter that can end the requesting session
 * has exactly one honest value here — the other one duplicates
 * `POST /auth/logout`, which additionally clears the cookies this route cannot
 * see. Accepting the flag would mean shipping a second, worse logout whose only
 * distinguishing feature is that it leaves the caller holding a dead cookie, and
 * a default that must never be flipped is better expressed as no parameter.
 *
 * This is the endpoint someone reaches for after "I think my password leaked".
 * It has to work while they are still signed in, or they will use it and then
 * find they cannot change the password afterwards.
 *
 * ## Why it does NOT touch the password or the lockout counters
 *
 * `completePasswordReset` revokes sessions as a CONSEQUENCE of a credential
 * change. This one is the reverse and stays that way: a person who ends stray
 * sessions has not proven anything new about their credential, so nothing here
 * clears `failed_login_count` or `locked_until`. Folding the two together would
 * make session hygiene a lockout-reset oracle.
 *
 * ## Audited, unlike the single-session revoke (#1643)
 *
 * This used to write nothing, on the reasoning that the audit trail records
 * what administrators do to other people. The session-containment research
 * (#1531, S5) showed the cost: an incident timeline could not see that a person
 * had contained a suspected compromise, or when. One `info` entry per call —
 * also when nothing else was live, because "they tried to contain it and there
 * was nothing to end" is evidence too — carrying ids and a count only.
 */
export async function revokeOtherOwnSessions(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date
): Promise<RevokeOtherOwnSessionsResult> {
  const identityId = await resolveCallerIdentity(tx, tenantId, tokenHash, now);

  if (!identityId) return { outcome: "unauthenticated" };

  const revoked = (await tx`
    UPDATE awcms_sessions
    SET revoked_at = ${now}
    WHERE tenant_id = ${tenantId}
      AND identity_id = ${identityId}
      AND token_hash <> ${tokenHash}
      AND revoked_at IS NULL
      AND expires_at > ${now}
    RETURNING id
  `) as { id: string }[];

  // #1643 (S5 of #1531) — audited in the SAME transaction as the revocation,
  // so an entry exists if and only if the sessions are gone. The membership
  // read names the actor: the session row carries an identity, the audit
  // column a tenant user, and the person acting IS the subject.
  const member = (await tx`
    SELECT id FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId} AND identity_id = ${identityId}
  `) as { id: string }[];

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: member[0]?.id,
    moduleKey: "identity_access",
    action: SELF_REVOKED_ALL_AUDIT_ACTION,
    resourceType: "identity",
    resourceId: identityId,
    severity: "info",
    message: `Signed out of ${revoked.length} other session(s) of their own.`,
    // Ids and a count only. No token, no token hash, no IP, no User-Agent:
    // the entry says THAT a person contained their sessions and WHEN, which is
    // what an incident timeline was missing, and nothing an attacker reading
    // the trail could replay or correlate.
    // The id list is bounded so one row cannot grow without limit; the count
    // is always exact.
    attributes: {
      revokedCount: revoked.length,
      revokedSessionIds: revoked
        .slice(0, AUDITED_SESSION_ID_LIMIT)
        .map((row) => row.id),
      revokedSessionIdsTruncated: revoked.length > AUDITED_SESSION_ID_LIMIT
    }
  });

  return { outcome: "revoked", revokedCount: revoked.length };
}
