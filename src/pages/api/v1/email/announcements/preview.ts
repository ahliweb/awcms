import { fail, ok } from "../../../../../modules/_shared/api-response";
import { refuseMachineCredential } from "../../../../../modules/_shared/machine-credential-refusal";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { authorizeInTransaction } from "../../../../../modules/identity-access/application/access-guard";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { previewAnnouncement } from "../../../../../modules/email/application/announcement-directory";
import { isEmailRecipientRingAvailable } from "../../../../../modules/email/domain/email-recipient-hash";
import { validateAnnouncementInput } from "../../../../../modules/email/domain/announcement-validation";
import {
  isRequestReservedEmailCategory,
  TEMPLATE_CATEGORY_RESERVED_CODE
} from "../../../../../modules/email/domain/email-sender";

const NOTIFICATION_GUARD = {
  moduleKey: "email",
  activityCode: "notification",
  action: "create" as const
};

const ANNOUNCEMENT_GUARD = {
  moduleKey: "email",
  activityCode: "announcement",
  action: "create" as const
};

type PreviewPrepared = {
  validation: ReturnType<typeof validateAnnouncementInput>;
};

/**
 * `POST /api/v1/email/announcements/preview` — dry-run: resolves the same
 * targeting criteria as the real send (Issue #497 §"Require preview/
 * dry-run before high-volume sends") and returns only a recipient COUNT
 * plus a rendered sample using synthetic data — never the actual
 * recipient list/addresses. Guarded by the same two-tier permission the
 * real send uses, so a caller can only preview what it could actually
 * send.
 *
 * ADR-0193 step 4: default `write` class (a dry run, not a send). The guard is
 * the `create` action, so a machine credential is refused explicitly (main
 * passed no client address, so every write-class credential was refused). A
 * bulk target runs the second guard after the charge, as on the send route.
 */
export const POST = defineTenantRoute<PreviewPrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request, "large");

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateAnnouncementInput(bodyRead.value) };
  },
  authorize: NOTIFICATION_GUARD,
  handler: async ({ tx, tenantId, auth, tokenHash, now, prepared }) => {
    const refused = refuseMachineCredential(auth);

    if (refused) return refused;

    const { validation } = prepared;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Announcement request is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    // Issue #1161: announcement routes no longer accept auth/security templates.
    if (isRequestReservedEmailCategory(input.templateKey)) {
      return fail(
        422,
        TEMPLATE_CATEGORY_RESERVED_CODE,
        "This template category is reserved for system security mail and cannot be sent as an announcement."
      );
    }

    const isBulk =
      input.target.type === "role" || input.target.type === "tenant";

    if (isBulk) {
      const bulkAuth = await authorizeInTransaction(
        tx,
        tenantId,
        tokenHash,
        now,
        ANNOUNCEMENT_GUARD
      );

      if (!bulkAuth.allowed) {
        return bulkAuth.denied;
      }
    }

    // No usable recipient-hash ring: the suppression filter cannot be applied,
    // so no count is offered (Issue #1663, ADR-0179).
    if (!isEmailRecipientRingAvailable()) {
      return fail(
        503,
        "KEY_RING_UNAVAILABLE",
        "Recipient hash keys are not configured on this deployment."
      );
    }

    const preview = await previewAnnouncement(
      tx,
      tenantId,
      input.templateKey,
      input.variables,
      input.target,
      input.locale
    );

    if (!preview) {
      return fail(
        404,
        "TEMPLATE_NOT_FOUND",
        `No active template found for templateKey "${input.templateKey}".`
      );
    }

    return ok(preview);
  }
});
