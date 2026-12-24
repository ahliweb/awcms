/**
 * Concrete adapter for `AuthNotificationPort` (ADR-0011) — owned by `email`,
 * the module that actually implements delivery. Same shape as
 * `workflow-notification-port-adapter.ts`: it wraps the existing
 * `enqueueAnnouncement` unchanged and adds no new provider integration.
 *
 * Only a composition root (`src/pages/api/v1/auth/password/forgot.ts`) may
 * import this file — never `identity-access/application/**`.
 *
 * Two details that are NOT incidental:
 *
 * - `enqueueAnnouncement` returns `null` when the tenant has no ACTIVE template
 *   for the key, and an empty recipient list when the address is suppressed or
 *   the tenant user is inactive. Both collapse to `enqueued: false` here, which
 *   the caller audits — see the port's own doc comment.
 * - `userName` is deliberately NOT passed in `variables`:
 *   `enqueueAnnouncement` sets it per recipient from the profile's display
 *   name, and passing one here would be overwritten anyway. The
 *   `auth.password_reset` template's declared variables (`email-template-categories.ts`)
 *   are therefore satisfied by `resetUrl` + `expiresInMinutes` from the caller
 *   plus `userName` from the resolver.
 *
 * ## Locale
 *
 * Both operations render the subject here, at enqueue, in the language the
 * dispatcher will render the body in (`tenant-mail-locale.ts`). The defaults of
 * the two functions they call are English, so leaving the locale out puts an
 * English subject above another language's text (Issue #2255).
 */
import { enqueueAnnouncement } from "./announcement-directory";
import { enqueueDirectAddressEmail } from "./direct-address-notification";
import { isEmailRecipientRingAvailable } from "../domain/email-recipient-hash";
import { logRecipientRingUnavailable } from "./recipient-ring-guard";
import { SECURITY_MAIL_GRANT } from "./security-mail-grant";
import { fetchTenantMailLocale } from "./tenant-mail-locale";
import type {
  AuthAddressNotificationRequest,
  AuthNotificationPort,
  AuthNotificationRequest,
  AuthNotificationResult
} from "../../_shared/ports/auth-notification-port";

export function createEmailAuthNotificationAdapter(): AuthNotificationPort {
  return {
    async enqueueAuthNotification(
      tx: Bun.SQL,
      request: AuthNotificationRequest
    ): Promise<AuthNotificationResult> {
      // No recipient-hash ring: nothing is queued and the requester learns
      // nothing (Issue #1663, ADR-0179); the operator reads the error log.
      if (!isEmailRecipientRingAvailable()) {
        logRecipientRingUnavailable(request.tenantId);

        return { enqueued: false };
      }

      const result = await enqueueAnnouncement(
        tx,
        request.tenantId,
        request.templateKey,
        request.variables,
        { type: "users", userIds: [request.recipientTenantUserId] },
        request.correlationId ?? crypto.randomUUID(),
        await fetchTenantMailLocale(tx, request.tenantId),
        undefined,
        // The internal auth port is the sender of security mail (Issue #1161
        // audit H-1): only `identity_access` reaches it, never a request body.
        SECURITY_MAIL_GRANT
      );

      return { enqueued: (result?.recipientCount ?? 0) > 0 };
    },

    /**
     * Delegates to `enqueueDirectAddressEmail` rather than `enqueueAnnouncement`
     * — the latter resolves recipients through `awcms_tenant_users` and would
     * return an empty list for every invitee, which is exactly the account
     * assumption this operation exists to escape. Still enqueue-only: the
     * dispatcher sends later, outside any transaction (ADR-0006).
     */
    async enqueueAuthAddressNotification(
      tx: Bun.SQL,
      request: AuthAddressNotificationRequest
    ): Promise<AuthNotificationResult> {
      if (!isEmailRecipientRingAvailable()) {
        logRecipientRingUnavailable(request.tenantId);

        return { enqueued: false };
      }

      return enqueueDirectAddressEmail(
        tx,
        request.tenantId,
        request.templateKey,
        request.recipientAddress,
        request.variables,
        request.correlationId ?? crypto.randomUUID(),
        await fetchTenantMailLocale(tx, request.tenantId),
        SECURITY_MAIL_GRANT
      );
    }
  };
}
