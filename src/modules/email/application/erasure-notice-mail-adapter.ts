/**
 * `email`'s answer to {@link ErasureNoticeMailPort} (Issue #2405): can this address
 * get the notice, and under which hash does the queue store it.
 *
 * The notice is `security` mail: an unsubscribe does not hold it back, a block set by
 * an administrator does (`suppressionBlocksPurpose`).
 */
import type { ErasureNoticeMailPort } from "../../_shared/ports/erasure-notice-mail-port";
import {
  buildEmailRecipientHashes,
  matchesAnyRecipientForm,
  requireEmailRecipientRing
} from "../domain/email-recipient-hash";
import { fetchSuppressedRecipientHashes } from "./suppression-directory";

export function createErasureNoticeMailAdapter(
  emailEnabled: boolean
): ErasureNoticeMailPort {
  return {
    async checkAddress(tx, tenantId, address) {
      if (!emailEnabled) return { outcome: "email_off" };

      const hashes = buildEmailRecipientHashes(
        tenantId,
        address,
        requireEmailRecipientRing()
      );
      const suppressed = await fetchSuppressedRecipientHashes(
        tx,
        tenantId,
        "security",
        hashes.all
      );

      return matchesAnyRecipientForm(suppressed, hashes)
        ? { outcome: "suppressed" }
        : { outcome: "queued", addressHash: hashes.primary };
    }
  };
}
