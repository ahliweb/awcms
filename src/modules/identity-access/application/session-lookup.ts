import { verifyPresentedCredential } from "../../../lib/auth/presented-credential";
import { sessionCredentialCurrent } from "./session-credential-epoch";
import { currentRequestCountsAsActivity } from "./session-activity";
import {
  resolveSessionIdlePolicy,
  SESSION_ACTIVITY_STAMP_INTERVAL_SEC
} from "./session-idle-policy";

export type ActiveSession = {
  id: string;
  tenant_id: string;
  identity_id: string;
};

export async function resolveActiveSession(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date,
  options: { countsAsActivity?: boolean } = {}
): Promise<ActiveSession | null> {
  // `sessionCredentialCurrent` is read as a column, not applied as a filter, so
  // ONE statement tells the three cases apart: no row at all (an unknown
  // credential: nothing more to do), a row that is no longer current (idle, or
  // behind the principal's credential epoch: `revokeIfIdle` may stamp it), and a
  // current row. An unknown credential therefore costs a single read.
  const rows = await tx`
    SELECT s.id, s.tenant_id, s.identity_id, s.expires_at, s.revoked_at,
           s.last_seen_at < now() - interval '1 second' * ${SESSION_ACTIVITY_STAMP_INTERVAL_SEC}::int
             AS activity_stamp_due,
           ${sessionCredentialCurrent(tx)} AS credential_current
    FROM awcms_sessions s
    WHERE s.tenant_id = ${tenantId} AND s.token_hash = ${tokenHash}
  `;
  const session = rows[0] as
    | {
        id: string;
        tenant_id: string;
        identity_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        activity_stamp_due: boolean;
        credential_current: boolean;
      }
    | undefined;

  if (!session) return null;
  if (!session.credential_current) {
    await revokeIfIdle(tx, tenantId, tokenHash);
    return null;
  }
  if (session.revoked_at) return null;
  if (new Date(session.expires_at).getTime() <= now.getTime()) return null;

  verifyPresentedCredential(tenantId, tokenHash);

  const countsAsActivity =
    options.countsAsActivity ?? currentRequestCountsAsActivity();

  if (countsAsActivity && session.activity_stamp_due) {
    await stampSessionActivity(tx, tenantId, session.id);
  }

  return {
    id: session.id,
    tenant_id: session.tenant_id,
    identity_id: session.identity_id
  };
}

/**
 * Makes an idle refusal a FACT in the row (#1642 audit follow-up).
 *
 * The idle bound is evaluated against the live configuration, so without this
 * an operator who later LOOSENS `AUTH_SESSION_IDLE_TIMEOUT_*` would bring back
 * every session that had already been refused as idle. Run only when the
 * lookup found a row that is no longer current (never for an unknown
 * credential); stamps only a still-unrevoked row that is idle by the
 * policy in force now. `SKIP LOCKED` so it never queues behind another request
 * holding the row; one short statement inside the request transaction (a
 * separate transaction would need a second connection per refusal).
 *
 * Limit: a session that is never presented again after going idle is never
 * stamped, and a loosened bound would revive it.
 */
async function revokeIfIdle(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string
): Promise<void> {
  const idle = resolveSessionIdlePolicy();

  await tx`
    UPDATE awcms_sessions
    SET revoked_at = now()
    WHERE id IN (
      SELECT id FROM awcms_sessions
      WHERE tenant_id = ${tenantId} AND token_hash = ${tokenHash}
        AND revoked_at IS NULL
        AND last_seen_at <= now() - interval '1 second' * (
          CASE WHEN assurance_level = 'aal1'
               THEN ${idle.aal1Sec}::int ELSE ${idle.aal2Sec}::int END
        )
      FOR UPDATE SKIP LOCKED
    )
  `;
}

/**
 * Slides the inactivity clock (#1642) — at most once per
 * `SESSION_ACTIVITY_STAMP_INTERVAL_SEC`, and only for a session that was just
 * found live.
 *
 * `FOR UPDATE SKIP LOCKED`: when another request of the same session already
 * holds the row (stamping it, or a long transaction that did), this one does
 * not queue behind it — that request's stamp is as good as this one's. The
 * `last_seen_at` re-check inside the subquery keeps two near-simultaneous
 * requests from both writing. Database clock on both sides, like the check.
 */
async function stampSessionActivity(
  tx: Bun.SQL,
  tenantId: string,
  sessionId: string
): Promise<void> {
  await tx`
    UPDATE awcms_sessions
    SET last_seen_at = now()
    WHERE id IN (
      SELECT id FROM awcms_sessions
      WHERE tenant_id = ${tenantId} AND id = ${sessionId}
        AND revoked_at IS NULL
        AND last_seen_at < now() - interval '1 second' * ${SESSION_ACTIVITY_STAMP_INTERVAL_SEC}::int
      FOR UPDATE SKIP LOCKED
    )
  `;
}

export function extractBearerToken(
  authorizationHeader: string | null
): string | null {
  if (!authorizationHeader) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());

  return match?.[1] ?? null;
}
