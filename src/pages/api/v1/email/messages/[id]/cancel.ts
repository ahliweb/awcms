import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { log } from "../../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { cancelEmailMessage } from "../../../../../../modules/email/application/email-message-directory";

const CANCEL_GUARD = {
  moduleKey: "email",
  activityCode: "message",
  action: "cancel" as const
};

/**
 * `POST /api/v1/email/messages/{id}/cancel` (Issue #499) — the technical
 * mitigation behind doc's "accidental bulk send" incident-response note: an
 * operator can stop a still-queued message (`queued`/`retry_wait`) before
 * the dispatcher claims it. A message already `sending`/`sent`/`failed`/
 * `cancelled`/`suppressed` reports `409 NOT_CANCELLABLE` rather than a
 * silent no-op, so an operator racing the dispatcher gets an honest answer.
 *
 * ADR-0193 step 4: default `write` class, deliberately not `sensitive_write`:
 * it is a containment action (stop a queued send), so an operator cancelling
 * messages in bulk during an incident must not share the 20 per minute budget
 * with grants and invitations (owner decision 2026-12-17). A machine credential
 * cannot cancel (outside the ADR-0092 write ceiling), as before.
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  authorize: CANCEL_GUARD,
  handler: async ({ tx, tenantId, auth, params, locals }) => {
    const messageId = params.id;
    const correlationId = locals.correlationId;

    if (!messageId) {
      return fail(400, "VALIDATION_ERROR", "Message id is required.");
    }

    const result = await cancelEmailMessage(tx, tenantId, messageId);

    if (result.outcome === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", "Email message not found.");
    }

    if (result.outcome === "not_cancellable") {
      return fail(
        409,
        "NOT_CANCELLABLE",
        `Message is "${result.currentStatus}" and can no longer be cancelled.`
      );
    }

    if (result.outcome === "erasure_notice") {
      return fail(
        409,
        "ERASURE_NOTICE_NOT_CANCELLABLE",
        "This message tells a person that their data will be or was erased. It cannot be cancelled. Restore the profile or place a legal hold to stop the erasure itself."
      );
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "email",
      action: "message_cancelled",
      resourceType: "email_message",
      resourceId: messageId,
      severity: "warning",
      message: `Email message cancelled: ${result.entry.category}.`,
      attributes: { category: result.entry.category },
      correlationId
    });

    log("info", "email.message.cancelled", {
      correlationId: result.entry.correlationId ?? correlationId,
      tenantId,
      moduleKey: "email",
      category: result.entry.category
    });

    return ok(result.entry);
  }
});
