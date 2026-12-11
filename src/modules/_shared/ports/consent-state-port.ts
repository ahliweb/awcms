/**
 * `ConsentStatePort` -- the CURRENT consent state of a channel contact, read from
 * the module that owns the evidence (Issue #1485 O2, ADR-0187 slice S3, audit of
 * #1904 MEDIUM-A). Capability `consent_state` 1.0.0, provided by
 * `telegram_engagement`.
 *
 * ## Why a port, and why not the event log
 *
 * The state is `telegram_engagement`'s own: its append-only consent ledger, whose
 * opt-in belongs to the webhook path (the dispatcher role cannot write one). A
 * `consent.changed` EVENT is an announcement, and the role that appends some of
 * them may append any payload, so a consumer that reads the state from the event
 * log can be told "the contact opted in" by a forged event. A consumer asks THIS
 * port instead; the module that owns the ledger answers from the ledger.
 *
 * ## Two faces, one rule
 *
 * - SQL: `awcms_telegram_engagement_contact_opted_out(tenant, account, contact)`
 *   (`sql/972`), a narrow SECURITY DEFINER read, because the consumer's
 *   decisions run in SQL too (the stop predicate and the task insert guard of
 *   `crm_follow_up` are database functions);
 * - TypeScript: this interface and the adapter
 *   `telegram-engagement/application/consent-state-port-adapter.ts`, which calls
 *   the SQL function, for application callers.
 *
 * ## Contract
 *
 * `hasActiveOptOut` is true iff, for this `(channelAccountId, contactRef)`, the
 * latest ledger row of ANY purpose is an `opt_out`. A purpose with no row is not
 * opted out; a contact of another account or tenant, or an unknown or malformed
 * reference, is not opted out. READ-ONLY, ids only, a boolean out, no access
 * check (a system caller under the tenant context). Under a session tenant that
 * differs from `tenantId` the answer is `false`.
 *
 * The port imports nothing from any module.
 */
export interface ConsentStatePort {
  hasActiveOptOut(
    tx: Bun.SQL,
    tenantId: string,
    channelAccountId: string,
    contactRef: string
  ): Promise<boolean>;
}
