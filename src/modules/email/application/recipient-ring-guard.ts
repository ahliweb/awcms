/**
 * What an enqueue caller that must not reveal anything does when the
 * recipient-hash ring is missing (Issue #1663, ADR-0179 section 4.5).
 *
 * The enqueue paths throw {@link EmailRecipientRingUnavailableError} rather than
 * write an unkeyed hash. An admin route turns the same condition into a 503; but
 * the auth ports (password reset, invitation), the workflow port and the public
 * newsletter form answer a requester who must learn nothing about the deployment
 * or the account, so they ASK FIRST ({@link isEmailRecipientRingAvailable}), and
 * when there is no ring they treat it as "nothing was queued", exactly like a
 * tenant with no active template. The operator reads the error log
 * (`email.recipient_ring.unavailable`) and the `config:validate` failure that
 * production refuses to start without.
 *
 * Asked before any statement and not caught around one: a `catch` around an open
 * transaction is what `db:transaction-swallow:check` exists to refuse.
 */
import { log } from "../../../lib/logging/logger";

export function logRecipientRingUnavailable(tenantId: string): void {
  log("error", "email.recipient_ring.unavailable", {
    moduleKey: "email",
    tenantId
  });
}
