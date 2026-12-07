import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import {
  loadEmailSenderHealth,
  logEmailSenderRefusal
} from "../../../../../../modules/email/application/email-sender-directory";
import {
  checkEmailTestSendRate,
  decideEmailTestRecipient,
  enqueueEmailTestSend
} from "../../../../../../modules/email/application/email-test-send";
import {
  asUuid,
  personOnlyRefusal,
  readIdempotencyKey,
  runIdempotent
} from "../../../../../../modules/email/application/webhook-route-support";
import {
  EMAIL_TEST_SEND_IDEMPOTENCY_SCOPE,
  validateEmailTestSendInput
} from "../../../../../../modules/email/domain/email-test-send";
import {
  evaluateEmailSenderHealth,
  type EmailSenderSelection
} from "../../../../../../modules/email/domain/email-sender";
import {
  isEmailSenderRoutingEnabled,
  resolveEmailMailketingCreditFloor,
  resolveEmailSenderHealthMaxAgeMs
} from "../../../../../../modules/email/domain/email-sender-config";
import {
  loadEmailSenderAccess,
  tryLoadEmailSenderPort
} from "../../../../../../modules/email/infrastructure/channel-account-loaders";

const GUARD = {
  moduleKey: "email",
  activityCode: "senders",
  action: "test"
} as const;

type Prepared = { idempotencyKey: string; payload: unknown };

/** One answer for unknown, another tenant's, unoperable, unverified, stale and out-of-scope senders: no existence oracle. */
const senderUnavailable = (): Response =>
  fail(
    422,
    "SENDER_UNAVAILABLE",
    "That sender cannot send a test now: it must be a verified sender of this tenant that you operate and that is ready to send."
  );

/** One answer for every address that is not the caller's own login or on the allowlist. */
const recipientNotAllowed = (): Response =>
  fail(
    422,
    "RECIPIENT_NOT_ALLOWED",
    "A test email can go only to your own login address or to an address on this tenant's test-recipient list."
  );

/**
 * `POST /api/v1/email/senders/{accountId}/test-send` (Issue #1521, follow-up of
 * #1162) — queue ONE fixed test email as a ready tenant-owned sender.
 *
 * HIGH-RISK (it asks the provider to send real mail as the tenant's brand and
 * spends its credit): `email.senders.test`, a signed-in PERSON (a machine
 * credential is refused), an `Idempotency-Key`, `confirm: true` in the body, a
 * small fixed rate limit per tenant and per sender, and an audit row at
 * `warning` carrying ids and codes only.
 *
 * The message is an ordinary outbox row in the `system.test_send` category with
 * a fixed template: no provider call happens here (ADR-0006). `email:dispatch`
 * sends it later, applying the same suppression re-check and sender-health
 * freshness gate as any other message, and its outcome is visible on
 * `/admin/email-queue`. Suppression is NOT decided here, so a suppressed
 * recipient looks exactly like any other until the dispatcher marks the row.
 *
 * Refusals are uniform by design. The sender must be a verified, ready Mailketing
 * sender identity of THIS tenant that the caller operates under the
 * `channel_accounts` rules; an unknown id, another tenant's id, a sender the
 * caller cannot operate and one that is not ready are one `422
 * SENDER_UNAVAILABLE`. The recipient must be the caller's own login address or
 * on the tenant's allowlist; anything else is one `422 RECIPIENT_NOT_ALLOWED`.
 * Neither answer says why.
 *
 * `prepare` (idempotency key, body size, JSON) runs before the permission check,
 * as in its siblings; the field-level validation (including `confirm`) runs
 * only after authorization. The raw recipient is never stored in the audit row,
 * the idempotency record, the response or a log: the masked form is.
 */
export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const read = await readJsonBody(request);

    if (read.tooLarge) return bodyTooLargeResponse(read.limitBytes);

    if (read.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    return { idempotencyKey, payload: read.value };
  },
  authorize: GUARD,
  handler: async (context) => {
    const { tx, tenantId, auth, prepared, locals } = context;
    const refused = personOnlyRefusal(auth);

    if (refused) return refused;

    const validation = validateEmailTestSendInput(prepared.payload);

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Test send request is invalid.",
        {},
        validation.errors
      );
    }

    const env = process.env;

    if (!isEmailSenderRoutingEnabled(env)) {
      return fail(
        409,
        "SENDER_ROUTING_DISABLED",
        "Tenant email senders are not enabled on this deployment."
      );
    }

    const accountId = asUuid(context.params.accountId);

    if (!accountId) return senderUnavailable();

    const [access, port] = await Promise.all([
      loadEmailSenderAccess(),
      tryLoadEmailSenderPort()
    ]);

    if (!access || !port) return senderUnavailable();

    const actor = auth.context.tenantUserId;

    if (!(await access.canUseAccount(context, GUARD, accountId, "operator"))) {
      return senderUnavailable();
    }

    const verdict = await port.resolveEmailSender(tx, {
      tenantId,
      accountId,
      capability: "dm",
      withDisplayName: true
    });

    if (!verdict.usable) {
      logEmailSenderRefusal(
        tenantId,
        `test_send_denied_${verdict.reason}`,
        locals.correlationId
      );

      return senderUnavailable();
    }

    // The dispatcher's own freshness gate, applied before queueing too: a test
    // that would only be held is refused up front rather than left to age.
    const health = await loadEmailSenderHealth(tx, tenantId, verdict.sender);
    const hold = evaluateEmailSenderHealth({
      sender: health.sender,
      account: health.account,
      now: context.now,
      maxAgeMs: resolveEmailSenderHealthMaxAgeMs(env),
      creditFloor: resolveEmailMailketingCreditFloor(env)
    });

    if (hold !== null) {
      logEmailSenderRefusal(
        tenantId,
        `test_send_held_${hold}`,
        locals.correlationId
      );

      return senderUnavailable();
    }

    const decision = await decideEmailTestRecipient(
      tx,
      tenantId,
      actor,
      validation.value.recipient
    );

    if (!decision.allowed) return recipientNotAllowed();

    const { recipient } = decision;
    const sender = verdict.sender;
    const selection: EmailSenderSelection = "explicit";

    return runIdempotent(
      tx,
      tenantId,
      EMAIL_TEST_SEND_IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      actor,
      // The normalised address: what is stored is `keyedRequestHash(payload)`,
      // an HMAC under IDEMPOTENCY_HMAC_SECRET, so the address is not recoverable
      // from it, and (unlike a recipient hash) it does not change when the
      // recipient-hash ring is rotated.
      { accountId, recipient: recipient.normalized },
      async () => {
        const rate = await checkEmailTestSendRate(tx, tenantId, accountId);

        if (!rate.allowed) {
          return fail(
            429,
            "RATE_LIMITED",
            "Too many test emails were sent recently. Try again later.",
            {},
            undefined,
            { "Retry-After": "3600" }
          );
        }

        const correlationId = locals.correlationId ?? crypto.randomUUID();
        const queued = await enqueueEmailTestSend(tx, {
          tenantId,
          actorTenantUserId: actor,
          correlationId,
          recipient,
          sender: {
            senderAccountId: sender.accountId,
            selection,
            policyVersion: null,
            senderAddress: sender.address,
            senderName: sender.displayName,
            businessScope: sender.businessScope
          }
        });

        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: actor,
          moduleKey: "email",
          action: "email_sender.test_send_queued",
          resourceType: "email_message",
          resourceId: queued.messageId,
          severity: "warning",
          message:
            queued.status === "queued"
              ? "A test email was queued through a tenant sender."
              : "A test email was recorded as suppressed through a tenant sender (the recipient is on the suppression list).",
          attributes: {
            status: queued.status,
            senderAccountId: sender.accountId,
            recipientSource: recipient.source,
            correlationId
          },
          correlationId
        });

        return {
          status: 202,
          body: {
            messageId: queued.messageId,
            status: queued.status,
            senderAccountId: sender.accountId,
            recipientMasked: recipient.masked,
            recipientSource: recipient.source
          }
        };
      }
    );
  }
});
