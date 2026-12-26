/**
 * "End all my sessions in every tenant" (#1644, S6 of #1531).
 *
 * `POST /api/v1/auth/sessions/revoke-all` ends the caller's other sessions in
 * ONE tenant. A person who belongs to several tenants and suspects a stolen
 * session had only one way to reach the others: change the password. This is
 * the same containment without the credential change.
 *
 * ## Three steps, one transaction
 *
 * 1. `advancePrincipalCredentialEpoch` — every session of the person in every
 *    tenant is refused from its next request (sql/144). This is the actual
 *    kill; it needs no cross-tenant write.
 * 2. `restampOwnSessionAfterCredentialChange` — the session that asked stays
 *    signed in, exactly as after a self-service password change. Without it the
 *    caller would hold a dead cookie and an Idempotency-Key replay could never
 *    reach its stored response.
 * 3. `awcms_end_own_sessions_everywhere` (sql/485, idle check sql/580) —
 *    stamps `revoked_at` and writes one audit row IN EACH TENANT the person
 *    belongs to. A request transaction cannot write another tenant's rows, so
 *    this one step is a narrow SECURITY DEFINER function bound to the caller's
 *    own token hash. It refuses an idle caller session by itself, with the
 *    same bound `sessionCredentialCurrent` applies.
 *
 * The caller learns one number: how many sessions ended. Never a tenant id or
 * name, not even of their own memberships.
 *
 * An identity with no principal link (a repair case, sql/112) has no other
 * tenant to reach; its sessions here are ended and audited locally.
 */
import { verifyPresentedCredential } from "../../../lib/auth/presented-credential";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { advancePrincipalCredentialEpoch } from "./principal-store";
import { sessionCredentialCurrent } from "./session-credential-epoch";
import { resolveSessionIdlePolicy } from "./session-idle-policy";
import { restampOwnSessionAfterCredentialChange } from "./session-directory";

export const ENDED_EVERYWHERE_AUDIT_ACTION = "own_sessions.ended_everywhere";

export type EverywhereCaller = {
  identityId: string;
  principalId: string | null;
  tenantUserId: string;
};

/** The calling person, from the session token. `null` = one 401 for every reason. */
export async function resolveEverywhereCaller(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date
): Promise<EverywhereCaller | null> {
  const rows = (await tx`
    SELECT s.identity_id, i.principal_id, tu.id AS tenant_user_id
    FROM awcms_sessions s
    JOIN awcms_identities i
      ON i.id = s.identity_id AND i.tenant_id = s.tenant_id
    JOIN awcms_tenant_users tu
      ON tu.identity_id = s.identity_id AND tu.tenant_id = s.tenant_id
    WHERE s.tenant_id = ${tenantId}
      AND s.token_hash = ${tokenHash}
      AND s.revoked_at IS NULL
      AND s.expires_at > ${now}
      AND ${sessionCredentialCurrent(tx)}
  `) as {
    identity_id: string;
    principal_id: string | null;
    tenant_user_id: string;
  }[];

  const row = rows[0];

  if (!row) return null;

  verifyPresentedCredential(tenantId, tokenHash);

  return {
    identityId: row.identity_id,
    principalId: row.principal_id,
    tenantUserId: row.tenant_user_id
  };
}

export async function endOwnSessionsEverywhere(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    tokenHash: string;
    caller: EverywhereCaller;
    now: Date;
    correlationId?: string;
  }
): Promise<{ revokedCount: number }> {
  const { tenantId, tokenHash, caller, now, correlationId } = input;

  if (!caller.principalId) {
    const revoked = (await tx`
      UPDATE awcms_sessions
      SET revoked_at = ${now}
      WHERE tenant_id = ${tenantId}
        AND identity_id = ${caller.identityId}
        AND token_hash <> ${tokenHash}
        AND revoked_at IS NULL
        AND expires_at > ${now}
      RETURNING id
    `) as { id: string }[];

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: caller.tenantUserId,
      moduleKey: "identity_access",
      action: ENDED_EVERYWHERE_AUDIT_ACTION,
      resourceType: "identity",
      resourceId: caller.identityId,
      severity: "warning",
      message: `The person ended all of their sessions in every tenant; ${revoked.length} live session(s) ended here.`,
      attributes: { revokedCount: revoked.length, initiatedHere: true },
      correlationId
    });

    return { revokedCount: revoked.length };
  }

  await advancePrincipalCredentialEpoch(tx, caller.principalId);
  await restampOwnSessionAfterCredentialChange(
    tx,
    tenantId,
    caller.identityId,
    tokenHash
  );

  // The definer re-checks the caller's inactivity itself (sql/580, #1650). It
  // cannot read the environment, so the operator's bounds travel as arguments;
  // the function accepts them only inside the range this module enforces and
  // falls back to the default otherwise — a caller cannot loosen the bound.
  const idle = resolveSessionIdlePolicy();
  const rows = (await tx`
    SELECT tenant_count, revoked_count
    FROM awcms_end_own_sessions_everywhere(
      ${tokenHash}, ${correlationId ?? null},
      ${idle.aal1Sec}::int, ${idle.aal2Sec}::int
    )
  `) as { tenant_count: number; revoked_count: number }[];

  return { revokedCount: rows[0]?.revoked_count ?? 0 };
}
