/**
 * A login lockout ends the person's live sessions (#1641, S3 of #1531).
 *
 * Before this, reaching the failed-attempt threshold refused NEW logins and left
 * every existing session working — so "the account is locked" did not end a
 * stolen session that was already in use, which is the case a lockout most
 * often follows (somebody holding a session is now guessing the password it did
 * not come with, e.g. through `POST /auth/password/change`).
 *
 * ## Two halves, because a lockout is principal-wide and a transaction is not
 *
 * The lockout lives on the PRINCIPAL (ADR-0086: one human, one counter, no
 * tenant column). The transaction that records the failure is scoped to at most
 * one tenant, and `awcms_sessions` is FORCE RLS. So:
 *
 * 1. `recordPrincipalLoginFailure` advances `credential_epoch` in the same
 *    statement that sets `locked_until`. Every session minted before the lock is
 *    refused by every reader in every tenant — the password-reset mechanism
 *    (sql/144), reused rather than re-invented.
 * 2. This function additionally stamps `revoked_at` on the identity's sessions
 *    in the tenant the failure happened in, and writes the audit entry there.
 *    The epoch already refuses them; the stamp makes the end of each session a
 *    FACT in the row (the instant an investigation reads), not an inference
 *    from two columns.
 *
 * Other tenants get the epoch only: no transaction here can write their rows or
 * their audit trail. Their sessions stop working on the next request all the
 * same.
 *
 * ## This is a denial-of-service lever, knowingly
 *
 * Anyone who knows an address can already lock it by failing N logins. With
 * this change the same N failures also sign the person out everywhere. The
 * owner decided (2026-12-01) that a lock which leaves a stolen session alive is
 * the worse failure; the per-source rate limit on login is the backstop against
 * using it at scale. Recorded as an open decision in the module README.
 *
 * ## The only caller of `recordPrincipalLoginFailure`
 *
 * Every path that counts a failed password goes through `countLoginFailure`, so
 * none can count a failure, trip the lock, and forget the sessions. Pinned by
 * `tests/lockout-ends-sessions.test.ts`.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { recordPrincipalLoginFailure } from "./principal-store";

/** Audit action written when a lockout ends the identity's sessions in a tenant. */
export const LOCKOUT_SESSIONS_ENDED_AUDIT_ACTION = "sessions.ended_by_lockout";

/** At most this many session ids are listed in one audit row; the count stays exact. */
const AUDITED_SESSION_ID_LIMIT = 100;

export type LoginFailureTenantScope = {
  tenantId: string;
  identityId: string;
  now: Date;
  correlationId?: string;
};

export type CountLoginFailureInput = {
  principalId: string;
  maxFailedAttempts: number;
  lockoutCandidateAt: Date;
  /**
   * The tenant the failure happened in, or `null` for the tenantless login
   * (ADR-0088), which runs outside any tenant context. With `null` the
   * principal-wide epoch still ends every session; there is simply no tenant
   * whose rows or audit trail this transaction may write.
   */
  tenant: LoginFailureTenantScope | null;
};

export type CountLoginFailureResult = {
  /** True when THIS failure locked (or re-locked) the principal. */
  lockedOut: boolean;
  /** Sessions stamped revoked in `tenant`; 0 when not locked or tenantless. */
  revokedCount: number;
};

export async function countLoginFailure(
  tx: Bun.SQL,
  input: CountLoginFailureInput
): Promise<CountLoginFailureResult> {
  const { lockedOut } = await recordPrincipalLoginFailure(
    tx,
    input.principalId,
    input.maxFailedAttempts,
    input.lockoutCandidateAt
  );

  if (!lockedOut || !input.tenant) return { lockedOut, revokedCount: 0 };

  const { tenantId, identityId, now, correlationId } = input.tenant;

  // Live rows only: an expired session already ended on its own, and
  // `revoked_at IS NULL` keeps the FIRST revocation instant on revoked ones.
  const revoked = (await tx`
    UPDATE awcms_sessions
    SET revoked_at = ${now}
    WHERE tenant_id = ${tenantId}
      AND identity_id = ${identityId}
      AND revoked_at IS NULL
      AND expires_at > ${now}
    RETURNING id
  `) as { id: string }[];

  // Audited even when nothing was live here: "the lock fired and there was
  // nothing to end in this tenant" is still the moment every other tenant's
  // sessions stopped, and this is the only trail that can say so.
  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: "identity_access",
    action: LOCKOUT_SESSIONS_ENDED_AUDIT_ACTION,
    resourceType: "identity",
    resourceId: identityId,
    severity: "warning",
    message: `Login lockout ended ${revoked.length} live session(s) in this tenant and invalidated the person's sessions in every other tenant.`,
    attributes: {
      revokedCount: revoked.length,
      revokedSessionIds: revoked
        .slice(0, AUDITED_SESSION_ID_LIMIT)
        .map((row) => row.id),
      revokedSessionIdsTruncated: revoked.length > AUDITED_SESSION_ID_LIMIT,
      allTenantsInvalidated: true
    },
    correlationId
  });

  return { lockedOut, revokedCount: revoked.length };
}
