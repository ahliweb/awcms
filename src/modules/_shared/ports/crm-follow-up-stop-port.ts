/**
 * `CrmFollowUpStopPort` — how a producer tells `crm_follow_up` that a CONTACT
 * answered, so the staff cadence of the lead linked to that contact stops
 * (Issue #1485 O2, ADR-0187 section 1; ADR-0159 section 5 and K19.7).
 *
 * The shape is fixed HERE, in neutral ground: it imports nothing from any
 * module. `crm_follow_up` PROVIDES it (capability `crm_follow_up_stop`); its
 * adapter is a thin wrapper over the single stop write path
 * (`recordStopSignal`).
 *
 * ## Keyed by CONTACT, never by lead
 *
 * A producer knows a channel account and an OPAQUE contact reference, and never
 * a lead. The port resolves contact to lead itself, through the deterministic
 * and revocable `contact_link_evidence` (ADR-0148 section 6, invariant I7): a
 * contact with no active link stops nothing, and that is not an error, because
 * most inbound traffic is not from a lead. No match is ever guessed.
 *
 * ## The result carries counts, never a lead id
 *
 * So a producer cannot learn which leads exist or which contacts are linked.
 *
 * ## Ordering is a sequence, never a clock
 *
 * `sourceSequence` is the `event_sequence` of the inbound event (the monotone
 * INSERTION-order counter of `awcms_domain_events`; insertion order is not
 * commit order, see `sql/970`). A reply stops a lead permanently only if it is
 * ordered after the START of that lead's cadence (the earliest of its tasks);
 * one ordered before it (the message that created the lead) is ignored and
 * writes nothing. `now()` and a provider timestamp cannot order two events and
 * are not accepted here. The sequence is a decimal STRING because a bigint does
 * not survive a JS number.
 *
 * ## Who may call
 *
 * Calling the port performs NO access check and writes no audit row of its own
 * beyond the stop's audit: it is for system code running under the tenant
 * context (a descriptor-declared consumer). It is NOT an HTTP surface.
 *
 * ## Kinds
 *
 * `reply_received` (slice S1, fed by the inbox's `contact_replied` event) and,
 * since slice S3 (port version 1.1.0, with the widening of the database CHECK,
 * `sql/971`), `consent_withdrawn` (an `opt_out` of ANY purpose, owner decision 2)
 * and `sender_blocked` (an `opt_out` by a block or a provider refusal). The
 * consent kinds are fed by a sweep of the event log inside `crm_follow_up`'s own
 * dispatch pass, not by an event subscription (see the constants file).
 *
 * A consent stop applies only while an opt-out is in force in a REGISTERED
 * consent ledger (ADR-0187, `sql/1020`; the contract is in
 * `consent-state-port.ts`). A producer whose module registers none cancels the
 * running tasks once and holds nothing afterwards.
 */

export type CrmFollowUpContactStopKind =
  "reply_received" | "consent_withdrawn" | "sender_blocked";

export type CrmFollowUpContactStopRequest = {
  /** The channel account the contact wrote to (opaque uuid). */
  channelAccountId: string;
  /** The adapter's OPAQUE contact reference (`A-Za-z0-9._:-`, at most 128). */
  contactRef: string;
  kind: CrmFollowUpContactStopKind;
  /** The inbound event the stop is attributed to (the dedupe key, with the lead). */
  sourceEventId: string;
  /** Its `event_sequence`, as a positive decimal string. */
  sourceSequence: string;
  /** When the contact wrote or withdrew (the producer's server receipt time). */
  occurredAt: Date;
  /**
   * The module key of the caller; the audit row of the stop names it as its
   * `source` (port 1.2.0). Left out, the audit says `unspecified`.
   */
  producerModule?: string;
};

/**
 * Counts only. `leads` = leads actively linked to the contact; `stopped` = stops
 * newly recorded; `replayed` = stops that already existed for this source event;
 * `ignored` = signals ordered before the lead's cadence began (nothing written).
 * `leads` equals `stopped + replayed + ignored`. A failure is not a count: it is
 * thrown, so the caller's transaction retries.
 */
export type CrmFollowUpContactStopResult = {
  leads: number;
  stopped: number;
  replayed: number;
  ignored: number;
};

export interface CrmFollowUpStopPort {
  recordContactStop(
    tx: Bun.SQL,
    tenantId: string,
    request: CrmFollowUpContactStopRequest
  ): Promise<CrmFollowUpContactStopResult>;
}
