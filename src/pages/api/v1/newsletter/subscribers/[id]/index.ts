import { log } from "../../../../../../lib/logging/logger";
import {
  LEGAL_HOLD_ACTIVE_CODE,
  legalHoldGuardPortAdapter
} from "../../../../../../lib/retention/manual-erasure-legal-hold";
import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  personOnlyRefusal,
  readIdempotencyKey,
  runIdempotent
} from "../../../../../../modules/email/application/webhook-route-support";
import { removeSubscriber } from "../../../../../../modules/newsletter/application/subscriber-directory";
import {
  NEWSLETTER_ACTIVITY_CODE,
  NEWSLETTER_MODULE_KEY
} from "../../../../../../modules/newsletter/domain/newsletter-permissions";

/**
 * `DELETE /api/v1/newsletter/subscribers/{id}` (Issue #2449): removes an address
 * from the list for good, when the person asks the tenant for it.
 *
 * Its own permission, a signed-in person and an `Idempotency-Key`. No reason is
 * asked for: a free text would be a new place for the address. A legal hold wins
 * (`409 LEGAL_HOLD_ACTIVE`). A refusal is not stored, so the same key works once
 * its cause is gone. See `removeSubscriber` for what stays of a suppressed one.
 */
const NOT_FOUND = () =>
  fail(404, "RESOURCE_NOT_FOUND", "Subscriber not found.");

export const DELETE = defineTenantRoute<string>({
  workClass: "interactive",
  prepare: ({ request }) => readIdempotencyKey(request),
  authorize: {
    moduleKey: NEWSLETTER_MODULE_KEY,
    activityCode: NEWSLETTER_ACTIVITY_CODE,
    action: "delete"
  },
  handler: async ({ tx, auth, prepared, params, tenantId, locals }) => {
    const refused = personOnlyRefusal(auth);

    if (refused) return refused;

    const id = asUuid(params.id);

    if (!id) return NOT_FOUND();

    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "newsletter_subscriber_remove",
      prepared,
      actor,
      { id },
      async () => {
        const result = await removeSubscriber(
          tx,
          tenantId,
          actor,
          id,
          legalHoldGuardPortAdapter,
          locals.correlationId
        );

        switch (result.outcome) {
          case "not_found":
            return NOT_FOUND();
          case "held":
            return fail(
              409,
              LEGAL_HOLD_ACTIVE_CODE,
              "An active legal hold applies to this data, so it cannot be erased. Release the hold first."
            );
          case "already_removed":
            return fail(
              409,
              "SUBSCRIBER_ALREADY_REMOVED",
              "The address was removed already."
            );
          case "ring_unavailable":
            return fail(
              503,
              "KEY_RING_UNAVAILABLE",
              "A suppressed address can only be removed when EMAIL_RECIPIENT_HASH_KEYS is set."
            );
        }

        log("info", "newsletter.subscriber.removed", {
          correlationId: locals.correlationId,
          tenantId,
          moduleKey: NEWSLETTER_MODULE_KEY,
          subscriberId: id
        });

        return { status: 200, body: { id, stillRefused: result.stillRefused } };
      }
    );
  }
});
