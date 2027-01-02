/**
 * Capability port (ADR-0011): how `comments` puts one transactional mail to a
 * typed address in the queue without importing `email` (Issue #2592).
 *
 * The adapter is `email/application/direct-address-mail-adapter.ts`. Only a
 * composition root (a route, or the erasure replay) imports it. Nothing is sent
 * here: the dispatcher sends later, outside any transaction.
 */
export type DirectAddressMailRequest = {
  tenantId: string;
  /**
   * A template category of `email` (a base or a `derived.*` one). A security
   * category is refused.
   */
  templateKey: string;
  recipientAddress: string;
  variables: Record<string, string>;
  /** The language of the mail; the tenant's default when left out. */
  locale?: string;
  correlationId?: string;
};

export type DirectAddressMailCancellation = {
  tenantId: string;
  templateKey: string;
  recipientAddress: string;
};

export type DirectAddressMailPort = {
  /**
   * `enqueued: false`: no hash ring, no active template, or the address is
   * suppressed. The caller must not tell the requester which.
   */
  enqueueDirectAddressMail(
    tx: Bun.SQL,
    request: DirectAddressMailRequest
  ): Promise<{ enqueued: boolean }>;
  /**
   * Cancels the mails of one template to one address that still wait, and
   * returns how many. A mail being sent, or already sent, stays.
   */
  cancelQueuedDirectAddressMail(
    tx: Bun.SQL,
    cancellation: DirectAddressMailCancellation
  ): Promise<number>;
};
