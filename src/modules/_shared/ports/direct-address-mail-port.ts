/**
 * Capability port (ADR-0011): how `comments` puts one transactional mail to a
 * typed address in the queue without importing `email` (Issue #2592).
 *
 * The adapter is `email/application/direct-address-mail-adapter.ts`. Only a
 * composition root (a route) imports it. Enqueue only: the dispatcher sends
 * later, outside any transaction.
 */
export type DirectAddressMailRequest = {
  tenantId: string;
  /** A `derived.*` category. A security category is refused. */
  templateKey: string;
  recipientAddress: string;
  variables: Record<string, string>;
  /** The language of the mail; the tenant's default when left out. */
  locale?: string;
  correlationId?: string;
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
};
