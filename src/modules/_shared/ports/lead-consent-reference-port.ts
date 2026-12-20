/**
 * `LeadConsentReferencePort` -- how the CONSENT AUTHORITY tells `crm_leads` which
 * consent record concerns a lead (Issue #1676, ADR-0153 N3, owner decision of 6
 * December 2026). Capability `lead_consent_reference` 1.0.0, provided by
 * `crm_leads`.
 *
 * ## What the module stores: an opaque reference, never a consent
 *
 * `crm_leads` keeps ONE opaque reference per lead, written by the authority
 * through this port, and publishes `lead.consent_changed` when it changes. It
 * never stores a consent status, a purpose, a channel, a grant or a withdrawal,
 * never derives one from a reference, and never decides that a lead may be
 * contacted: a consumer that needs the person's consent asks the authority, with
 * the reference, at the time it needs the answer (ADR-0153 L11). An imported
 * lead, a social follower and a vendor-list entry have no reference until the
 * authority writes one.
 *
 * ## Who the authority is
 *
 * There is no consent authority for a LEAD inside this repository. The ledgers
 * that exist here are per channel contact (`telegram_engagement`, read through
 * `consent_state`) or per submission (`website_engagement`), not per lead, and
 * ADR-0148 section 2.5 records the CRM consent as owned downstream by the
 * consuming product (the `commerce` adapter of `awcms-one`). So, exactly like
 * `crm_lead` (conversion confirmation), the port has NO in-repo caller: the
 * authority is a module of the consuming product that depends on this
 * capability. Nothing in this repository can write a reference: there is no
 * HTTP route, no job and no event consumer that does (a test pins it), so
 * staff cannot assert a consent reference by hand and an import or webhook
 * never creates one (ADR-0153 L9).
 *
 * ## Fail closed
 *
 * Every refusal is a RETURNED outcome and writes nothing: a missing, anonymised
 * or foreign-tenant lead (`not_found`, one answer for all three), the module
 * switched off for the deployment or the tenant (`module_disabled`), a
 * malformed request (`input_invalid`), a change older than the stored one
 * (`stale`) and a reused change id (`change_ref_reused`). The adapter validates
 * every field itself; it never trusts the caller's shape.
 *
 * ## The composition root authorizes
 *
 * Like the rest of the ports, calling the adapter performs NO access check: the
 * authority's composition root MUST authorize its own principal under its own
 * permission before calling `recordConsentReference`. The adapter writes the
 * audit row and the outbox event itself, in the caller's transaction, so a
 * caller cannot forget either.
 *
 * ## Opaque ids only
 *
 * `reference` and `changeRef` are stored in clear and carried in the event and
 * the audit row: they MUST be opaque ids issued by the authority, never an
 * email, a phone, a name or a national id. The format check cannot tell an
 * opaque id from a phone number; this is the authority's contract (which is why
 * the reference is erased with the lead).
 *
 * ## Replay and order
 *
 * `changeRef` is the replay key: the same change delivered again is a no-op
 * (`replayed`). `occurredAt` is the watermark: a change whose `occurredAt` is
 * not strictly later than the stored one is `stale` and writes nothing, so an
 * older change delivered late can never overwrite a newer one. A write that
 * does not change the reference or the authority (a re-statement) only advances
 * the watermark (`unchanged`) and publishes nothing.
 *
 * `tx` is the CALLER's tenant-scoped transaction. The port imports nothing from
 * any module.
 */

export type LeadConsentReference = {
  /** The authority's opaque reference, or `null` when the authority cleared it. */
  reference: string | null;
  /** The code of the authority that wrote it. */
  authorityKey: string;
  /** The authority's own id of the last change (the replay key). */
  changeRef: string;
  /** When the authority says the last change happened. */
  occurredAt: Date;
  /** When `crm_leads` stored it. */
  recordedAt: Date;
};

export type LeadConsentReferenceRequest = {
  leadId: string;
  /** Lowercase code of the writing authority, `a-z0-9_.-`, 2 to 63 characters, starting with a letter. */
  authorityKey: string;
  /** The replay key: `A-Za-z0-9._:-`, at most 128 characters. */
  changeRef: string;
  /** The opaque reference (`A-Za-z0-9._:-`, at most 128), or `null` to clear it. */
  reference: string | null;
  /** When the change happened; not in the future (5 minutes of skew), not before 1900. */
  occurredAt: Date;
};

export type LeadConsentReferenceOutcome =
  | { outcome: "recorded"; recordedAt: Date }
  | { outcome: "unchanged" | "replayed" }
  | {
      outcome:
        | "not_found"
        | "module_disabled"
        | "input_invalid"
        | "stale"
        | "change_ref_reused";
    };

export interface LeadConsentReferencePort {
  /**
   * Records, replaces or clears the lead's consent reference, publishes
   * `lead.consent_changed` (when the reference or the authority changed) and
   * writes one audit row, all in `tx`.
   */
  recordConsentReference(
    tx: Bun.SQL,
    tenantId: string,
    actorTenantUserId: string | null,
    request: LeadConsentReferenceRequest,
    correlationId?: string | null
  ): Promise<LeadConsentReferenceOutcome>;

  /**
   * The lead's current reference, or `null` when no authority has written one
   * (or the lead does not exist, is anonymised or belongs to another tenant).
   * READ-ONLY, ids only, no access check (a system caller under the tenant
   * context).
   */
  readConsentReference(
    tx: Bun.SQL,
    tenantId: string,
    leadId: string
  ): Promise<LeadConsentReference | null>;
}
