/**
 * Capability port (ADR-0011): how `data_lifecycle` learns whether a notice about an
 * automatic erasure can go to an address, without importing `email` (Issue #2405).
 *
 * Only the answer crosses here. The mail itself is put in the queue by
 * the functions of `sql/1190` and `sql/1192`, in the same call that records the
 * notice. The adapter is `email/application/erasure-notice-mail-adapter.ts`. Only the
 * job scripts and the route that approves an erasure import it.
 */
export type ErasureNoticeAddressAnswer =
  /** `addressHash`: the keyed hash the queue stores, which the database cannot compute. */
  | { outcome: "queued"; addressHash: string }
  | { outcome: "suppressed" }
  | { outcome: "email_off" };

export type ErasureNoticeMailPort = {
  /**
   * Reads only. Throws when e-mail is on and the hash ring is not usable: a notice
   * that was due must stay due, not count as "cannot be told".
   */
  checkAddress(
    tx: Bun.SQL,
    tenantId: string,
    address: string
  ): Promise<ErasureNoticeAddressAnswer>;
};
