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
 *
 * ## Two passes, argon2id in between (Issue #1962)
 *
 * The verify runs under the `auth_hash` gate with NO transaction open, so this
 * function is called twice by a handler that runs through
 * `runWithOutsideWork` (`lib/auth/outside-transaction-work.ts`):
 *
 * - pass 1 (`proof` omitted): resolves the credential the person signs in with
 *   and, when there is one to verify against, answers `verify_required` with
 *   the hash to verify. It writes nothing.
 * - pass 2 (`proof` given): takes the principal row lock FIRST (the lock order
 *   of login and reset; identity row second), re-resolves the credential, and
 *   counts the proof only if the credential is STILL the one that was verified.
 *   A password replaced while the verify ran (a reset, or a change from another
 *   tenant) makes the proof stale; it is then refused and charged like a wrong
 *   password, as `login.ts` does, because the one thing a stale proof must
 *   never do is authenticate against the new credential. The lock holds to
 *   COMMIT, so the credential cannot change between this comparison and the
 *   caller's write (own-password change writes the new hash under it).
 */
import { verifyPassword } from "../../../lib/auth/password";
import { OutsideTransactionWork } from "../../../lib/auth/outside-transaction-work";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  advancePrincipalCredentialEpoch,
  findPrincipalByEmail,
  findPrincipalById,
  loadPrincipalSecret,
  lockPrincipalByEmail,
  lockPrincipalById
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
  | { outcome: "no_credential" }
  /**
   * Pass 1 only: there is a credential to verify the password against, and the
   * caller must do that OUTSIDE its transaction (`currentPasswordWork`) and call
   * again with the proof. Nothing was written.
   */
  | {
      outcome: "verify_required";
      credentialHash: string;
      loginIdentifier: string;
    };

/**
 * What the outside verify established: the password matched (or not) THIS
 * stored hash. `null` when pass 1 found nothing to verify against. A claim, not
 * an authentication: pass 2 decides what it is worth.
 */
export type CurrentPasswordProof = {
  credentialHash: string;
  matched: boolean;
} | null;

/** The verify, to run with no transaction open (gated by `auth_hash`). */
export function currentPasswordWork(
  password: string,
  credentialHash: string
): OutsideTransactionWork<CurrentPasswordProof> {
  return new OutsideTransactionWork(async (signal) => ({
    credentialHash,
    matched: await verifyPassword(password, credentialHash, { signal })
  }));
}

type CredentialState =
  | { kind: "no_credential" }
  | { kind: "locked"; principalId: string }
  | {
      kind: "ready";
      principalId: string | null;
      loginIdentifier: string;
      credentialHash: string;
    };

type IdentityCredentialRow = {
  password_hash: string;
  principal_id: string | null;
  login_identifier: string;
};

/**
 * The credential the person signs in with right now, resolved by ONE rule for
 * both passes (the comparison in pass 2 is meaningless otherwise). `lock: true`
 * takes the principal row lock first and reads the identity AFTER it, so no
 * writer that follows the principal-first order can change either between this
 * read and COMMIT; an identity with no principal at all is locked itself.
 */
async function resolveCredentialState(
  tx: Bun.SQL,
  input: { tenantId: string; identityId: string; now: Date },
  lock: boolean
): Promise<CredentialState> {
  const readIdentity = async (
    forUpdate: boolean
  ): Promise<IdentityCredentialRow | undefined> => {
    const rows = (
      forUpdate
        ? await tx`
            SELECT password_hash, principal_id, login_identifier FROM awcms_identities
            WHERE tenant_id = ${input.tenantId} AND id = ${input.identityId}
              AND status = 'active'
            FOR NO KEY UPDATE
          `
        : await tx`
            SELECT password_hash, principal_id, login_identifier FROM awcms_identities
            WHERE tenant_id = ${input.tenantId} AND id = ${input.identityId}
              AND status = 'active'
          `
    ) as IdentityCredentialRow[];

    return rows[0];
  };

  let identity = await readIdentity(false);

  if (!identity) return { kind: "no_credential" };

  // Exactly how `login.ts` finds the person: by ADDRESS, not by the identity's
  // link. An identity that was never linked (ADR-0085's missed-writer case) must
  // still be verified against the credential the person signs in with, or this
  // check and the login would disagree for it (#1004 re-audit L2).
  const principal = identity.principal_id
    ? lock
      ? await lockPrincipalById(tx, identity.principal_id)
      : await findPrincipalById(tx, identity.principal_id)
    : lock
      ? await lockPrincipalByEmail(tx, identity.login_identifier)
      : await findPrincipalByEmail(tx, identity.login_identifier);

  if (lock) {
    // After the principal lock (or, with no principal, under the identity's
    // own): the hash and status compared below are the ones that stay true.
    identity = await readIdentity(!principal);

    if (!identity) return { kind: "no_credential" };
  }

  if (
    principal?.lockedUntil &&
    new Date(principal.lockedUntil).getTime() > input.now.getTime()
  ) {
    return { kind: "locked", principalId: principal.id };
  }

  // The login rule: the principal's credential once promoted, else the
  // identity's own hash.
  const credentialHash = principal?.hasCredential
    ? ((await loadPrincipalSecret(tx, principal.id))?.passwordHash ?? undefined)
    : identity.password_hash;

  if (!credentialHash) return { kind: "no_credential" };

  return {
    kind: "ready",
    principalId: principal?.id ?? null,
    loginIdentifier: identity.login_identifier,
    credentialHash
  };
}

export async function verifyCurrentPassword(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    identityId: string;
    now: Date;
    /**
     * The session presenting the password, whose failure budget a wrong one
     * charges; `null` only for the enrolment-grant path, which has no session.
     */
    budget: { tokenHash: string } | null;
  },
  /** Omitted in pass 1; the outside verify's result in pass 2. */
  proof?: CurrentPasswordProof
): Promise<CurrentPasswordResult> {
  const state = await resolveCredentialState(tx, input, proof !== undefined);

  if (state.kind === "no_credential") return { outcome: "no_credential" };
  if (state.kind === "locked") {
    return { outcome: "locked", principalId: state.principalId };
  }

  if (proof === undefined) {
    return {
      outcome: "verify_required",
      credentialHash: state.credentialHash,
      loginIdentifier: state.loginIdentifier
    };
  }

  // The proof counts only against the credential that is STILL current. A
  // password replaced while the verify ran leaves `matched` true for a hash
  // that no longer signs anyone in; it is refused like a wrong password.
  const matched =
    proof !== null &&
    proof.matched &&
    proof.credentialHash === state.credentialHash;

  if (matched) {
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
      principalId: state.principalId,
      loginIdentifier: state.loginIdentifier
    };
  }

  const principalId = state.principalId;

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
