/**
 * Password-reset application logic (Wave 2 delta auth, adapted from awcms-micro
 * Issue #496) — the first real producer of `awcms_email_messages` in this repo.
 * Reuses what already exists rather than rebuilding auth: `login.ts`'s
 * tenant/identity/tenant_user active checks, `session-token.ts`'s token shape
 * (via `lib/auth/reset-token.ts`'s twin `generateResetToken`/`hashResetToken`),
 * and `tenant-auth-policy.ts`'s SSO-only rule.
 *
 * ## Enumeration-safe by construction
 *
 * `requestPasswordReset` returns `outcome: "ineligible"` for EVERY case a
 * caller must not be able to tell apart — unknown identifier, inactive
 * identity, inactive tenant-user, inactive tenant, SSO-only identity,
 * non-mailable identifier — and the endpoint responds with one fixed 200 body
 * for every outcome including success. The distinction survives only in the
 * audit trail, which is tenant-scoped, RLS-protected and never part of a
 * response.
 *
 * ## Three adaptations beyond the micro original
 *
 * 1. **SSO-only identities are refused.** `awcms` has a tenant auth policy
 *    (`password_login_enabled=false` + a break-glass allow-list, sql/025) that
 *    micro does not. Without this check, password reset would be a supported,
 *    unauthenticated way to mint a working password for an identity whose
 *    tenant deliberately turned password login off — a policy bypass with a
 *    friendly UI.
 * 2. **Delivery goes through a capability port**, not an INSERT into
 *    `awcms_email_messages`. That table belongs to `email` (ADR-0013 §6); the
 *    micro original wrote into it directly. See
 *    `_shared/ports/auth-notification-port.ts`.
 * 3. **A non-mailable `login_identifier` is ineligible** rather than enqueued
 *    (`isMailableLoginIdentifier`).
 */
import { setPrincipalCredentialForIdentity } from "./principal-store";
import type { HashedPassword } from "../../../lib/auth/password";
import {
  validateNewPassword,
  type PasswordViolation
} from "../../../lib/auth/password-policy";
import {
  generateResetToken,
  hashResetToken
} from "../../../lib/auth/reset-token";
import { sealUrlParams } from "../../../lib/security/secure-url-params";
import type { AuthNotificationPort } from "../../_shared/ports/auth-notification-port";
import {
  evaluatePasswordResetToken,
  isMailableLoginIdentifier,
  type PasswordResetDenyReason
} from "../domain/password-reset-policy";
import { getMfaStatus } from "./mfa";
import { revokeAllSessionsForIdentity } from "./session-revocation";
import { isPasswordLoginDisabledForIdentity } from "./tenant-auth-policy";

/** The `email` template + category the reset link is delivered through (seeded by `email:templates:seed-defaults`). */
export const PASSWORD_RESET_TEMPLATE_KEY = "auth.password_reset";

export type ResetLinkOptions = {
  tokenTtlMinutes: number;
  /** Base URL the link is built from, e.g. `${APP_URL}/reset-password`. */
  resetUrlBase: string;
};

export type RequestPasswordResetOptions = ResetLinkOptions & {
  notifications: AuthNotificationPort;
  correlationId?: string;
};

/**
 * `"ineligible"` covers every case the response must not distinguish.
 * `"delivery_unavailable"` means the identity WAS eligible and a token was
 * issued, but nothing could be queued (no active `auth.password_reset` template
 * for the tenant, or the address is suppressed) — an operator-visible
 * misconfiguration, still invisible to the caller.
 */
export type RequestPasswordResetOutcome =
  "enqueued" | "ineligible" | "delivery_unavailable";

export type RequestPasswordResetResult = {
  outcome: RequestPasswordResetOutcome;
  /** Set only when an eligible identity resolved — never for `"ineligible"`. */
  identityId?: string;
};

const INELIGIBLE: RequestPasswordResetResult = { outcome: "ineligible" };

export async function requestPasswordReset(
  tx: Bun.SQL,
  tenantId: string,
  loginIdentifier: string,
  now: Date,
  options: RequestPasswordResetOptions
): Promise<RequestPasswordResetResult> {
  const tenantRows = (await tx`
    SELECT status FROM awcms_tenants WHERE id = ${tenantId}
  `) as { status: string }[];

  if (tenantRows[0]?.status !== "active") {
    return INELIGIBLE;
  }

  if (!isMailableLoginIdentifier(loginIdentifier)) {
    return INELIGIBLE;
  }

  const identityRows = (await tx`
    SELECT id, status
    FROM awcms_identities
    WHERE tenant_id = ${tenantId} AND login_identifier = ${loginIdentifier}
  `) as { id: string; status: string }[];
  const identity = identityRows[0];

  if (!identity || identity.status !== "active") {
    return INELIGIBLE;
  }

  const tenantUserRows = (await tx`
    SELECT id, status FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId} AND identity_id = ${identity.id}
  `) as { id: string; status: string }[];
  const tenantUser = tenantUserRows[0];

  if (!tenantUser || tenantUser.status !== "active") {
    return INELIGIBLE;
  }

  // Adaptation 1 (see header): an identity the tenant has taken off password
  // login cannot recover a password. Collapses into the same generic outcome —
  // the caller learns nothing about the tenant's auth policy either.
  if (await isPasswordLoginDisabledForIdentity(tx, tenantId, identity.id)) {
    return INELIGIBLE;
  }

  const resetUrl = await issueResetLink(
    tx,
    tenantId,
    identity.id,
    now,
    options
  );

  const delivery = await options.notifications.enqueueAuthNotification(tx, {
    tenantId,
    templateKey: PASSWORD_RESET_TEMPLATE_KEY,
    recipientTenantUserId: tenantUser.id,
    variables: {
      resetUrl,
      expiresInMinutes: String(options.tokenTtlMinutes)
    },
    correlationId: options.correlationId
  });

  return {
    outcome: delivery.enqueued ? "enqueued" : "delivery_unavailable",
    identityId: identity.id
  };
}

/**
 * A reset link for an account that cannot receive mail, for the operator to hand
 * over (ADR-0209, `bun run identity:reset-link`). The same refusals as
 * `requestPasswordReset`, except that the login needs no mailbox. `null` when the
 * account may not reset a password. The caller audits it and never logs the link.
 */
export async function issueOperatorResetLink(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date,
  options: ResetLinkOptions
): Promise<{ identityId: string; resetUrl: string } | null> {
  const [account] = (await tx`
    SELECT i.id
    FROM awcms_tenant_users tu
    JOIN awcms_identities i
      ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
    JOIN awcms_tenants t ON t.id = tu.tenant_id
    WHERE tu.tenant_id = ${tenantId} AND tu.id = ${tenantUserId}
      AND tu.status = 'active' AND i.status = 'active' AND t.status = 'active'
  `) as { id: string }[];

  if (
    !account ||
    (await isPasswordLoginDisabledForIdentity(tx, tenantId, account.id))
  ) {
    return null;
  }

  return {
    identityId: account.id,
    resetUrl: await issueResetLink(tx, tenantId, account.id, now, options)
  };
}

async function issueResetLink(
  tx: Bun.SQL,
  tenantId: string,
  identityId: string,
  now: Date,
  options: ResetLinkOptions
): Promise<string> {
  // Supersede any still-outstanding token BEFORE issuing the new one, so a user
  // who clicks "forgot password" twice never has two simultaneously-live links.
  await tx`
    UPDATE awcms_password_reset_tokens
    SET used_at = ${now}
    WHERE tenant_id = ${tenantId} AND identity_id = ${identityId}
      AND used_at IS NULL
  `;

  const rawToken = generateResetToken();
  const expiresAt = new Date(now.getTime() + options.tokenTtlMinutes * 60_000);

  await tx`
    INSERT INTO awcms_password_reset_tokens
      (tenant_id, identity_id, token_hash, issued_at, expires_at)
    VALUES (${tenantId}, ${identityId}, ${hashResetToken(rawToken)}, ${now}, ${expiresAt})
  `;

  // The completion endpoint is tenant-scoped (RLS) and requires the tenant
  // header, so the link has to carry the tenant as well as the token — the
  // `/reset-password` page reads both and sends them back. When
  // `AUTH_URL_PARAM_ENCRYPTION_KEY` is set, the pair is sealed into one opaque
  // `?p=` value (AES-256-GCM, tamper-evident) so the link exposes no guessable
  // parameter structure; otherwise it falls back to plain params. That fallback
  // is not a weakness: the token is already a 256-bit CSPRNG value and the
  // tenant id is not a secret.
  const sealed = sealUrlParams({ token: rawToken, tenantId });

  return sealed
    ? `${options.resetUrlBase}?p=${sealed}`
    : `${options.resetUrlBase}?token=${encodeURIComponent(rawToken)}&tenantId=${tenantId}`;
}

export type CompletePasswordResetResult =
  | { outcome: "success"; identityId: string }
  | { outcome: "invalid"; reason: PasswordResetDenyReason }
  /**
   * The link is live but the new password breaks the password policy. Nothing
   * was written and the token is NOT spent, so the person can try again with the
   * same link.
   */
  | {
      outcome: "password_rejected";
      violation: PasswordViolation;
      minLength: number;
    };

/**
 * What the read phase found: either a final answer, or a link that is live for
 * a password that passes the policy, so the caller may spend argon2id on it.
 */
export type PasswordResetPreconditions =
  | Exclude<CompletePasswordResetResult, { outcome: "success" }>
  | { outcome: "ready"; tokenId: string; identityId: string };

/**
 * Every refusal `completePasswordReset` has ever made, in the order it made
 * them, without writing anything. Shared by the two phases of Issue #1962 so
 * the read phase and the write phase cannot disagree about what a live link
 * is: the write phase runs it again with the token row locked and acts only on
 * what it finds then.
 */
async function checkPasswordResetPreconditions(
  tx: Bun.SQL,
  tenantId: string,
  rawToken: string,
  newPassword: string,
  now: Date,
  options: { lockToken: boolean }
): Promise<PasswordResetPreconditions> {
  const tokenHash = hashResetToken(rawToken);

  // `FOR UPDATE` (write phase only) makes redemption single-use under
  // concurrency, not just in sequence: two requests carrying the same link
  // would otherwise both read `used_at IS NULL`, both pass the evaluation, and
  // both reset the password. The row lock serializes them so the second one
  // sees `used_at` set and is rejected as `already_used`. Same
  // read-modify-write hazard the MFA replay counter had to close at the
  // database rather than in JS. The read phase takes no lock: it decides
  // nothing that the write phase does not decide again.
  const tokenRows = (
    options.lockToken
      ? await tx`
          SELECT id, identity_id, expires_at, used_at
          FROM awcms_password_reset_tokens
          WHERE tenant_id = ${tenantId} AND token_hash = ${tokenHash}
          FOR UPDATE
        `
      : await tx`
          SELECT id, identity_id, expires_at, used_at
          FROM awcms_password_reset_tokens
          WHERE tenant_id = ${tenantId} AND token_hash = ${tokenHash}
        `
  ) as {
    id: string;
    identity_id: string;
    expires_at: Date;
    used_at: Date | null;
  }[];
  const tokenRow = tokenRows[0];

  const evaluation = evaluatePasswordResetToken(
    tokenRow
      ? { expiresAt: new Date(tokenRow.expires_at), usedAt: tokenRow.used_at }
      : null,
    now
  );

  if (evaluation.outcome === "invalid") {
    return { outcome: "invalid", reason: evaluation.reason };
  }

  const identityRows = (await tx`
    SELECT id, status, login_identifier FROM awcms_identities
    WHERE tenant_id = ${tenantId} AND id = ${tokenRow!.identity_id}
  `) as { id: string; status: string; login_identifier: string }[];
  const identity = identityRows[0];

  // Deactivated between issue and redemption: reported as `not_found`, the same
  // reason an unknown token gets, because a live link must not become a probe
  // for whether an account was disabled.
  if (!identity || identity.status !== "active") {
    return { outcome: "invalid", reason: "not_found" };
  }

  // The same SSO-only refusal as the request path, re-checked here rather than
  // trusted from issue time: the tenant may have turned password login off in
  // between, and the whole point of that policy is that a password cannot be
  // used to get in.
  if (await isPasswordLoginDisabledForIdentity(tx, tenantId, identity.id)) {
    return { outcome: "invalid", reason: "not_found" };
  }

  // Issue #1961: the shared password policy, applied only now because its
  // minimum length depends on whether THIS account has MFA, which is unknown
  // until the token has named the account. It runs after every refusal above
  // (an unknown, spent, deactivated or SSO-only link answers exactly as before)
  // and before the hash, so a refused password costs no argon2id work and spends
  // nothing: the token stays usable for another try.
  const mfa = await getMfaStatus(tx, tenantId, identity.id);
  const policy = validateNewPassword(newPassword, {
    mfaEnrolled: mfa.enabled,
    loginIdentifier: identity.login_identifier
  });

  if (!policy.valid) {
    return {
      outcome: "password_rejected",
      violation: policy.violation,
      minLength: policy.minLength
    };
  }

  return { outcome: "ready", tokenId: tokenRow!.id, identityId: identity.id };
}

/**
 * Phase 1 of a reset (Issue #1962): a short transaction that answers every
 * refusal and otherwise says the link may proceed. It writes nothing and holds
 * no lock, so the argon2id hash that follows runs with no transaction open.
 */
export function preparePasswordReset(
  tx: Bun.SQL,
  tenantId: string,
  rawToken: string,
  newPassword: string,
  now: Date
): Promise<PasswordResetPreconditions> {
  return checkPasswordResetPreconditions(
    tx,
    tenantId,
    rawToken,
    newPassword,
    now,
    { lockToken: false }
  );
}

/**
 * Phase 3 of a reset (Issue #1962): takes the token row lock, re-checks every
 * precondition against the state it finds NOW (the token may have been spent,
 * the identity deactivated, the tenant switched to SSO-only, or MFA turned off
 * while the hash ran), and only then writes `newPassword.hash`.
 *
 * `newPassword` comes from `hashNewPassword`, which binds the hash to the
 * plaintext it was made from; the policy is re-validated on that plaintext, so
 * the hash written is always the hash of the password that passed it.
 */
export async function completePasswordReset(
  tx: Bun.SQL,
  tenantId: string,
  rawToken: string,
  newPassword: HashedPassword,
  now: Date
): Promise<CompletePasswordResetResult> {
  const checked = await checkPasswordResetPreconditions(
    tx,
    tenantId,
    rawToken,
    newPassword.plaintext,
    now,
    { lockToken: true }
  );

  if (checked.outcome !== "ready") return checked;

  const identity = { id: checked.identityId };
  const tokenRow = { id: checked.tokenId };
  const passwordHash = newPassword.hash;

  // Lock order (Issue #1962): principal first, then the identity row. The login
  // write phase locks the principal row before it touches the identity
  // (`lockPrincipalByEmail`, then `last_login_at`), so a reset that took the
  // identity row first would deadlock with a login that is completing for the
  // same person.
  // ADR-0086 — the LIVE lockout is on the principal, so clearing only the
  // identity's copy would leave the person locked out with a reset link that
  // appeared to work. This is the half of "move the writer" that is easiest to
  // forget and worst to forget: a global counter with a per-tenant reset means
  // an attacker who locked `alice@corp.com` out of every tenant cannot be undone
  // by the mail she was just sent.
  //
  // `setPrincipalCredential` also replaces the credential, so a reset performed
  // in ONE tenant changes the password everywhere — which is what "one human,
  // one credential" means, and why the reset mail says so.
  //
  // Finding A5 — it now also bumps `credential_epoch` in the same statement, and
  // that is what makes the reset global in the direction that matters. The
  // `revokeAllSessionsForIdentity` below can only reach THIS tenant's sessions
  // (FORCE RLS, one tenant per transaction), so before the epoch a person whose
  // tenant-B cookie was stolen could recover from tenant A, change the password
  // everywhere, and leave the stolen session working. Sessions in every other
  // tenant are now behind their principal's epoch and refused on their next
  // request, without this transaction ever writing outside its own tenant.
  await setPrincipalCredentialForIdentity(tx, identity.id, passwordHash);

  // Clearing the lockout state is intentional: whoever holds this link proved
  // control of the account's mailbox, which is a stronger signal than the
  // failed-attempt counter that locked it.
  await tx`
    UPDATE awcms_identities
    SET password_hash = ${passwordHash}, failed_login_count = 0,
        locked_until = NULL, updated_at = ${now}
    WHERE tenant_id = ${tenantId} AND id = ${identity.id}
  `;

  await tx`
    UPDATE awcms_password_reset_tokens
    SET used_at = ${now}
    WHERE tenant_id = ${tenantId} AND id = ${tokenRow.id}
  `;

  await revokeAllSessionsForIdentity(tx, tenantId, identity.id, now);

  return { outcome: "success", identityId: identity.id };
}
