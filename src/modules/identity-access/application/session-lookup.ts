import { sessionCredentialCurrent } from "./session-credential-epoch";
import { SESSION_ACTIVITY_STAMP_INTERVAL_SEC } from "./session-idle-policy";

export type ActiveSession = {
  id: string;
  tenant_id: string;
  identity_id: string;
};

export async function resolveActiveSession(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date
): Promise<ActiveSession | null> {
  const rows = await tx`
    SELECT s.id, s.tenant_id, s.identity_id, s.expires_at, s.revoked_at,
           s.last_seen_at < now() - interval '1 second' * ${SESSION_ACTIVITY_STAMP_INTERVAL_SEC}::int
             AS activity_stamp_due
    FROM awcms_sessions s
    WHERE s.tenant_id = ${tenantId} AND s.token_hash = ${tokenHash}
      AND ${sessionCredentialCurrent(tx)}
  `;
  const session = rows[0] as
    | {
        id: string;
        tenant_id: string;
        identity_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        activity_stamp_due: boolean;
      }
    | undefined;

  if (!session) return null;
  if (session.revoked_at) return null;
  if (new Date(session.expires_at).getTime() <= now.getTime()) return null;

  if (session.activity_stamp_due) {
    await stampSessionActivity(tx, tenantId, session.id);
  }

  return {
    id: session.id,
    tenant_id: session.tenant_id,
    identity_id: session.identity_id
  };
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
