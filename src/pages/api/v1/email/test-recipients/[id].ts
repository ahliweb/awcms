import { fail } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { removeEmailTestRecipient } from "../../../../../modules/email/application/email-test-recipients-directory";
import {
  asUuid,
  personOnlyRefusal,
  readIdempotencyKey,
  runIdempotent
} from "../../../../../modules/email/application/webhook-route-support";
import { EMAIL_TEST_RECIPIENT_REMOVE_SCOPE } from "../../../../../modules/email/domain/email-test-recipients";

const GUARD = {
  moduleKey: "email",
  activityCode: "test_recipients",
  action: "manage"
} as const;

/**
 * `DELETE /api/v1/email/test-recipients/{id}` (Issue #1627) — stop allowing an
 * address to receive a test email. A hard delete: the row is a hash and a masked
 * form, and the audit row (`warning`, id and MASKED address only) is the record.
 * HIGH-RISK like adding: `email.test_recipients.manage`, a signed-in person, an
 * `Idempotency-Key`. An unknown id, another tenant's id and a malformed id are
 * the same `404`. Messages already queued are not touched; a later test to that
 * address is refused as `RECIPIENT_NOT_ALLOWED`.
 */
export const DELETE = defineTenantRoute<string>({
  workClass: "interactive",
  prepare: ({ request }) => readIdempotencyKey(request),
  authorize: GUARD,
  handler: async (context) => {
    const refused = personOnlyRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);
    const notFound = (): Response =>
      fail(404, "NOT_FOUND", "Test recipient not found.");

    if (!id) return notFound();

    const { tx, tenantId, auth, locals } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      EMAIL_TEST_RECIPIENT_REMOVE_SCOPE,
      context.prepared,
      actor,
      { id },
      async () => {
        const removed = await removeEmailTestRecipient(tx, tenantId, id);

        if (!removed) return notFound();

        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: actor,
          moduleKey: "email",
          action: "email_test_recipient.removed",
          resourceType: "email_test_recipient",
          resourceId: removed.id,
          severity: "warning",
          message: "An address was removed from the test-recipient list.",
          attributes: { recipientMasked: removed.recipientMasked },
          correlationId: locals.correlationId
        });

        return { status: 200, body: { removed: true, id: removed.id } };
      }
    );
  }
});
