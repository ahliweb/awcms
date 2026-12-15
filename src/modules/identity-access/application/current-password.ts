/**
 * The ONE implementation of "does this string match the password this person
 * signs in with right now" for a caller who already holds a session (#1004,
 * finding H1; reused by `password-change` in #1035).
 *
 * ## Why a shared function
 *
 * Since ADR-0086 the live credential and the lockout belong to the PRINCIPAL (the
 * person, global), and `awcms_identities.password_hash` is only a per-tenant
 * copy that is stale as soon as the password is changed from another tenant.
 * Login handles that with a rule (`login.ts`): verify against the principal's
 * credential once one has been promoted, and against the identity's own hash
 * only until then. A re-authentication that read the identity hash directly
 * would accept a password the person has already replaced, and refuse the one
 * they now use - the exact "writer moved, readers did not" defect this
 * repository has paid for before. So the rule lives here once.
 *
 * ## A per-SESSION failure budget, not the login lockout (#1641, option A)
 *
 * A wrong password here used to count toward the GLOBAL login lockout. That
 * let anyone who knows the address fill the person's login counter so their
 * own next typo, from their own session, locked them out everywhere. Now the
 * check has its own budget per session (`awcms_sessions.reauth_failed_count`,
 * sql/486; AUTH_REAUTH_MAX_FAILURES_PER_SESSION, default 3, 1-10): when it is
 * spent the session is revoked, the person's credential epoch advances (every
 * other session, every tenant) and the event is audited; the caller answers
 * `session_ended`. A correct password resets the budget. The login counter is
 * read (a locked principal is still refused) but never written here.
 *
 * The enrolment-GRANT path has no session (`budget: null`): its failures are
 * bounded by the grant's lifetime and the route's per-source rate limit only.
 * Recorded as an open decision.
 */
import { verifyPasswordInTransactionUngated } from "../../../lib/auth/password";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  advancePrincipalCredentialEpoch,
  findPrincipalByEmail,
  findPrincipalById,
  loadPrincipalSecret
} from "./principal-store";

export const REAUTH_FAILURE_BUDGET_ENV = "AUTH_REAUTH_MAX_FAILURES_PER_SESSION";
export const DEFAULT_REAUTH_FAILURE_BUDGET = 3;
export const REAUTH_FAILURE_BUDGET_BOUNDS = { min: 1, max: 10 } as const;
export const REAUTH_BUDGET_EXHAUSTED_AUDIT_ACTION =
  "session.reauth_budget_exhausted";

/** Out-of-range or malformed values fall back to the default, never to "unbounded". */
export function resolveReauthFailureBudget(): number {
  const raw = process.env[REAUTH_FAILURE_BUDGET_ENV];

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_REAUTH_FAILURE_BUDGET;
  }

  const value = Number(raw);
  const { min, max } = REAUTH_FAILURE_BUDGET_BOUNDS;

  if (Number.isInteger(value) && value >= min && value <= max) return value;

  log("warning", "identity_access.reauth_budget.invalid_env_value", {
    moduleKey: "identity_access",
    envVar: REAUTH_FAILURE_BUDGET_ENV,
    value: raw,
    fallback: DEFAULT_REAUTH_FAILURE_BUDGET
  });

  return DEFAULT_REAUTH_FAILURE_BUDGET;
}

export type CurrentPasswordResult =
  /** The password matches the credential the person signs in with. */
  | { outcome: "ok"; principalId: string | null; loginIdentifier: string }
  /** It does not; the session's failure budget was charged and is not yet spent. */
  | { outcome: "invalid"; principalId: string | null }
  /** It does not, and that spent the session's budget: the session is revoked. */
  | { outcome: "session_ended"; principalId: string | null }
  /** The principal is locked out; nothing was verified. */
  | { outcome: "locked"; principalId: string }
  /** No credential exists to verify against, or the identity is gone/inactive. */
  | { outcome: "no_credential" };

export async function verifyCurrentPassword(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    identityId: string;
    password: string;
    now: Date;
    /**
     * The session presenting the password, whose failure budget a wrong one
     * charges; `null` only for the enrolment-grant path, which has no session.
     */
    budget: { tokenHash: string } | null;
  }
): Promise<CurrentPasswordResult> {
  const rows = (await tx`
    SELECT password_hash, principal_id, login_identifier FROM awcms_identities
    WHERE tenant_id = ${input.tenantId} AND id = ${input.identityId}
      AND status = 'active'
  `) as {
    password_hash: string;
    principal_id: string | null;
    login_identifier: string;
  }[];
  const identity = rows[0];

  if (!identity) return { outcome: "no_credential" };

  // Exactly how `login.ts` finds the person: by ADDRESS, not by the identity's
  // link. An identity that was never linked (ADR-0085's missed-writer case) must
  // still be verified against the credential the person signs in with, or this
  // check and the login would disagree for it (#1004 re-audit L2).
  const principal = identity.principal_id
    ? await findPrincipalById(tx, identity.principal_id)
    : await findPrincipalByEmail(tx, identity.login_identifier);

  if (
    principal?.lockedUntil &&
    new Date(principal.lockedUntil).getTime() > input.now.getTime()
  ) {
    return { outcome: "locked", principalId: principal.id };
  }

  // The login rule: the principal's credential once promoted, else the
  // identity's own hash.
  const credentialHash = principal?.hasCredential
    ? ((await loadPrincipalSecret(tx, principal.id))?.passwordHash ?? undefined)
    : identity.password_hash;

  if (!credentialHash) return { outcome: "no_credential" };

  if (
    await verifyPasswordInTransactionUngated(input.password, credentialHash)
  ) {
    if (input.budget) {
      await tx`
        UPDATE awcms_sessions SET reauth_failed_count = 0
        WHERE tenant_id = ${input.tenantId}
          AND token_hash = ${input.budget.tokenHash}
          AND reauth_failed_count > 0
      `;
    }

    return {
      outcome: "ok",
      principalId: principal?.id ?? null,
      loginIdentifier: identity.login_identifier
    };
  }

  const principalId = principal?.id ?? null;

  if (!input.budget) return { outcome: "invalid", principalId };

  // Charged in-DB (never read-modify-write) and only on a live row of the
  // calling identity, so K parallel wrong guesses cost K.
  const charged = (await tx`
    UPDATE awcms_sessions
    SET reauth_failed_count = LEAST(reauth_failed_count + 1, 100)
    WHERE tenant_id = ${input.tenantId}
      AND token_hash = ${input.budget.tokenHash}
      AND identity_id = ${input.identityId}
      AND revoked_at IS NULL
    RETURNING id, reauth_failed_count
  `) as { id: string; reauth_failed_count: number }[];

  const row = charged[0];

  if (!row || row.reauth_failed_count < resolveReauthFailureBudget()) {
    return { outcome: "invalid", principalId };
  }

  await tx`
    UPDATE awcms_sessions SET revoked_at = ${input.now}
    WHERE tenant_id = ${input.tenantId} AND id = ${row.id}
      AND revoked_at IS NULL
  `;

  if (principalId) await advancePrincipalCredentialEpoch(tx, principalId);

  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    moduleKey: "identity_access",
    action: REAUTH_BUDGET_EXHAUSTED_AUDIT_ACTION,
    resourceType: "identity",
    resourceId: input.identityId,
    severity: "warning",
    message:
      "A session spent its current-password failure budget: it was ended, and the person's sessions in every tenant were invalidated.",
    attributes: {
      sessionId: row.id,
      failedAttempts: row.reauth_failed_count,
      allTenantsInvalidated: principalId !== null
    }
  });

  return { outcome: "session_ended", principalId };
}
