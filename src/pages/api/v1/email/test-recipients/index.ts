import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  createEmailTestRecipient,
  listEmailTestRecipients
} from "../../../../../modules/email/application/email-test-recipients-directory";
import { normalizeIdentifierValue } from "../../../../../modules/profile-identity/domain/identifier";
import { emailRecipientHashesFor } from "../../../../../modules/email/domain/email-recipient-hash";
import {
  personOnlyRefusal,
  readIdempotencyKey,
  runIdempotent
} from "../../../../../modules/email/application/webhook-route-support";
import {
  EMAIL_TEST_RECIPIENT_ADD_SCOPE,
  EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT,
  validateEmailTestRecipientInput
} from "../../../../../modules/email/domain/email-test-recipients";

const GUARD = {
  moduleKey: "email",
  activityCode: "test_recipients",
  action: "manage"
} as const;

/**
 * `GET /api/v1/email/test-recipients` (Issue #1627) — the addresses a test email
 * may be sent to, besides a person's own login address, in their MASKED form.
 * Requires `email.test_recipients.manage`. Bounded by design (at most
 * {@link EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT} per tenant), so it is not paged.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: GUARD,
  handler: async ({ tx, tenantId }) =>
    ok({
      entries: await listEmailTestRecipients(tx, tenantId),
      limit: EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT
    })
});

type Prepared = { idempotencyKey: string; payload: unknown };

/**
 * `POST /api/v1/email/test-recipients` (Issue #1627) — allow one more address to
 * receive a test email. HIGH-RISK: `email.test_recipients.manage`, a signed-in
 * PERSON (a machine credential is refused), an `Idempotency-Key`, and an audit
 * row at `warning` that carries the MASKED address only.
 *
 * `prepare` (key, body size, JSON) runs before the permission check, as in its
 * siblings; field validation runs only after authorization. Only a hash and the
 * masked form are stored (`sql/468`); the response and the idempotency record
 * carry the masked form. Adding an address that is already listed is a no-op
 * answered `200 alreadyListed`; a full list is `409 LIST_FULL`.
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

    const validation = validateEmailTestRecipientInput(prepared.payload);

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Test recipient request is invalid.",
        {},
        validation.errors
      );
    }

    const actor = auth.context.tenantUserId;
    const hashes = emailRecipientHashesFor(
      tenantId,
      normalizeIdentifierValue("email", validation.value.recipient)
    );

    // After authorization and validation, before any work that would hash a
    // recipient: no usable ring is one uniform configuration error, and nothing
    // unkeyed is ever written (Issue #1663, ADR-0179 section 4.5).
    if (hashes === null) {
      return fail(
        503,
        "KEY_RING_UNAVAILABLE",
        "Recipient hash keys are not configured on this deployment."
      );
    }

    return runIdempotent(
      tx,
      tenantId,
      EMAIL_TEST_RECIPIENT_ADD_SCOPE,
      prepared.idempotencyKey,
      actor,
      // The NORMALISED address, not a recipient hash (audit F-4 of #1775). What
      // is stored is `keyedRequestHash(payload)`: an HMAC under
      // IDEMPOTENCY_HMAC_SECRET (a real secret in production, a per-process
      // random key otherwise), so the address is not recoverable from it. A
      // keyed recipient hash here changed with every ring rotation, and a replay
      // of an old key with the same body then answered 409.
      {
        recipient: normalizeIdentifierValue("email", validation.value.recipient)
      },
      async () => {
        const result = await createEmailTestRecipient(
          tx,
          tenantId,
          actor,
          validation.value.recipient
        );

        if (result.outcome === "limit_reached") {
          return fail(
            409,
            "LIST_FULL",
            "The test-recipient list is full. Remove an address before adding another."
          );
        }

        if (result.outcome === "ring_unavailable") {
          return fail(
            503,
            "KEY_RING_UNAVAILABLE",
            "Recipient hash keys are not configured on this deployment."
          );
        }

        if (result.outcome === "already_listed") {
          return { status: 200, body: { alreadyListed: true } };
        }

        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: actor,
          moduleKey: "email",
          action: "email_test_recipient.added",
          resourceType: "email_test_recipient",
          resourceId: result.entry.id,
          severity: "warning",
          message: "An address was added to the test-recipient list.",
          attributes: { recipientMasked: result.entry.recipientMasked },
          correlationId: locals.correlationId
        });

        return {
          status: 201,
          body: { alreadyListed: false, entry: result.entry }
        };
      }
    );
  }
});
