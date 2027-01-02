/**
 * `email`'s answer to {@link DirectAddressMailPort} (Issue #2592).
 *
 * No security grant is passed, so this path cannot send a security category: the
 * mail is transactional and an opt-out or a suppression holds it back.
 */
import type { DirectAddressMailPort } from "../../_shared/ports/direct-address-mail-port";
import { isEmailRecipientRingAvailable } from "../domain/email-recipient-hash";
import {
  cancelQueuedDirectAddressEmailById,
  enqueueDirectAddressEmail
} from "./direct-address-notification";
import { logRecipientRingUnavailable } from "./recipient-ring-guard";

export function createDirectAddressMailAdapter(): DirectAddressMailPort {
  return {
    async enqueueDirectAddressMail(tx, request) {
      // Asked first: nothing is queued and the requester learns nothing.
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
        request.locale
      );
    },
    cancelQueuedDirectAddressMail(tx, cancellation) {
      return cancelQueuedDirectAddressEmailById(
        tx,
        cancellation.tenantId,
        cancellation.templateKey,
        cancellation.messageId
      );
    }
  };
}
