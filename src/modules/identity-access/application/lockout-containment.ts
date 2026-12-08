/**
 * What a LOGIN lockout does about the person's live sessions (#1641, S3 of
 * #1531) — owner decision 2026-12-01, option A: it ends NONE of them.
 *
 * Anyone who knows an address can reach the lockout threshold. If a lock
 * ended sessions, every stranger would hold a remote "sign this person out
 * everywhere" button. So a login lockout blocks new logins only (unchanged
 * from before #1641) and TELLS the person instead: one security notice, at
 * most once an hour per identity, saying the account was locked after N
 * failed sign-ins and that if it was not them they can end all their
 * sessions (#1644, `POST /api/v1/auth/sessions/end-everywhere`, reachable from
 * the account page).
 *
 * The notice goes through the email module's outbox (`AuthNotificationPort`)
 * with the tenant's `system.security_notice` template. It is opt-in in the
 * same way every security notice is: a tenant with no active template sends
 * nothing. Every lock is audited either way (`login_lockout.notice`, outcome
 * `enqueued` | `no_template` | `rate_limited` | `no_member`). No PII beyond
 * the recipient address the outbox already holds: no IP, no identifier.
 *
 * The current-password check (password change, MFA enrolment re-auth) does
 * NOT come through here: it has its own per-session budget
 * (`current-password.ts`), and never writes the login counter.
 *
 * ## The only caller of `recordPrincipalLoginFailure`
 *
 * Both login paths go through `countLoginFailure`; pinned by
 * `tests/login-lockout-and-reauth-budget.test.ts`.
 */
import type { AuthNotificationPort } from "../../_shared/ports/auth-notification-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { MFA_SECURITY_NOTICE_TEMPLATE_KEY } from "./mfa-security-notice";
import { recordPrincipalLoginFailure } from "./principal-store";

export const LOCKOUT_NOTICE_AUDIT_ACTION = "login_lockout.notice";

/** At most one notice per identity in this window. */
export const LOCKOUT_NOTICE_INTERVAL_SEC = 3600;

export type LockoutNoticeOutcome =
  "enqueued" | "no_template" | "rate_limited" | "no_member";

export type LoginFailureTenantScope = {
  tenantId: string;
  identityId: string;
  now: Date;
  correlationId?: string;
  notifications: AuthNotificationPort;
  /** Absolute URL of the account page where the person can end every session. */
  accountUrl: string;
};

export type CountLoginFailureInput = {
  principalId: string;
  maxFailedAttempts: number;
  lockoutCandidateAt: Date;
  /** `null` for the tenantless login (ADR-0088): no tenant, no notice. */
  tenant: LoginFailureTenantScope | null;
};

export type CountLoginFailureResult = {
  /** True when THIS failure locked (or re-locked) the principal. */
  lockedOut: boolean;
  /** What happened to the notice; `null` when nothing locked or tenantless. */
  notice: LockoutNoticeOutcome | null;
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

  if (!lockedOut || !input.tenant) return { lockedOut, notice: null };

  const notice = await sendLockoutNotice(
    tx,
    input.tenant,
    input.maxFailedAttempts
  );

  return { lockedOut, notice };
}

async function sendLockoutNotice(
  tx: Bun.SQL,
  scope: LoginFailureTenantScope,
  attempts: number
): Promise<LockoutNoticeOutcome> {
  const { tenantId, identityId, correlationId } = scope;

  // Serialize concurrent locks of the same identity, so K parallel failures
  // past the threshold send one notice, not K.
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`lockout-notice:${identityId}`}, 0))
  `;

  const recent = (await tx`
    SELECT 1 FROM awcms_audit_events
    WHERE tenant_id = ${tenantId}
      AND action = ${LOCKOUT_NOTICE_AUDIT_ACTION}
      AND resource_type = 'identity'
      AND resource_id = ${identityId}
      AND attributes->>'outcome' <> 'rate_limited'
      AND created_at > now() - interval '1 second' * ${LOCKOUT_NOTICE_INTERVAL_SEC}::int
    LIMIT 1
  `) as unknown[];

  let outcome: LockoutNoticeOutcome;

  if (recent.length > 0) {
    outcome = "rate_limited";
  } else {
    const members = (await tx`
      SELECT id FROM awcms_tenant_users
      WHERE tenant_id = ${tenantId} AND identity_id = ${identityId}
        AND status = 'active'
    `) as { id: string }[];
    const tenantUserId = members[0]?.id;

    if (!tenantUserId) {
      outcome = "no_member";
    } else {
      const result = await scope.notifications.enqueueAuthNotification(tx, {
        tenantId,
        templateKey: MFA_SECURITY_NOTICE_TEMPLATE_KEY,
        recipientTenantUserId: tenantUserId,
        variables: {
          eventDescription:
            `Your account was locked after ${attempts} failed sign-in attempts. ` +
            `If this was not you, end all your sessions from ${scope.accountUrl} ` +
            "(this signs you out everywhere, in every organisation). / " +
            `Akun Anda dikunci setelah ${attempts} kali percobaan masuk gagal. ` +
            `Bila itu bukan Anda, akhiri semua sesi Anda dari ${scope.accountUrl} ` +
            "(ini mengeluarkan Anda dari semua sesi, di semua organisasi).",
          occurredAt: scope.now.toISOString(),
          // The notice must not carry the guesser's address: no IP at all.
          ipAddress: "-"
        },
        correlationId
      });

      outcome = result.enqueued ? "enqueued" : "no_template";
    }
  }

  // Audited whatever happened: the row is also the rate-limit memory, and
  // "locked, nobody told" is exactly what an investigation needs to see.
  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: "identity_access",
    action: LOCKOUT_NOTICE_AUDIT_ACTION,
    resourceType: "identity",
    resourceId: identityId,
    severity: "warning",
    message: `Login lockout engaged; security notice: ${outcome}.`,
    attributes: { outcome, attempts },
    correlationId
  });

  return outcome;
}
