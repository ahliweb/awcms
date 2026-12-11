/**
 * `CrmLeadPort` — how a downstream customer authority (for example the
 * `commerce` adapter of a consuming product, `awcms-one` #463) reads a lead's
 * state and records or reverses a conversion in `crm_leads` (Issue #1166,
 * ADR-0153 section 6, ADR-0011).
 *
 * The shape is fixed HERE, in neutral ground: `crm_leads` imports nothing from
 * a downstream product, and an adapter depends on THIS type, never on
 * `crm_leads`' `application/` or `domain/` code.
 *
 * ## Opaque ids only (ADR-0153 L6)
 *
 * The port carries ids, stage categories, source kinds and opaque references.
 * It returns no name, no contact value and no note: a caller that needs them
 * reads the lead through the HTTP surface under its own permission.
 *
 * `externalCustomerRef` and `evidenceRef` are stored in clear and carried in
 * events and audit rows: they MUST be opaque ids (a customer number, an invoice
 * id), never an email, a phone, a name or a national id. The format check
 * cannot tell an opaque id from a phone number; this is the adapter's contract.
 *
 * ## The composition root authorizes and audits
 *
 * Calling the adapter performs NO access check and writes NO audit row. The
 * consumer's composition root MUST authorize its actor through
 * `authorizeInTransaction` against `crm_leads.conversions.approve` before
 * calling `confirmConversion`/`reverseConversion`, and audit the business
 * action. (`POST /api/v1/crm-leads/leads/{id}/conversions` is such a root.)
 *
 * ## Transactions and replay
 *
 * `tx` is the CALLER's tenant-scoped transaction. A replayed confirmation (same
 * `evidenceRef`) is a no-op returning `replayed`; a business refusal is a
 * returned outcome, not an exception, and writes nothing.
 */

export type CrmLeadState = {
  leadId: string;
  pipelineId: string;
  stageKey: string;
  stageCategory:
    "new" | "working" | "qualified" | "converted" | "lost" | "disqualified";
  status: "open" | "merged" | "anonymized";
  mergedIntoLeadId: string | null;
  ownerTenantUserId: string | null;
  firstSourceKind: string | null;
  firstTouchId: string | null;
  externalCustomerRef: string | null;
  version: number;
};

export type CrmLeadConversionRequest = {
  leadId: string;
  /** The version of the lead the authority acted on (optimistic concurrency). */
  expectedVersion: number;
  externalCustomerRef: string;
  /** The replay key. `A-Za-z0-9._:-`, at most 128 characters. */
  evidenceRef: string;
  /** A converted stage of the current revision; omitted = the first one. */
  toStageKey?: string;
  occurredAt: Date;
};

export type CrmLeadConversionOutcome =
  | { outcome: "converted"; conversionId: string }
  | { outcome: "replayed"; conversionId: string }
  | {
      outcome:
        | "not_found"
        | "version_conflict"
        | "not_open"
        | "evidence_reused"
        | "already_converted"
        | "no_converted_stage"
        | "stage_not_found"
        | "transition_not_allowed"
        | "guard_not_met"
        | "input_invalid";
    };

export type CrmLeadReversalRequest = {
  conversionId: string;
  evidenceRef: string;
  occurredAt: Date;
};

export type CrmLeadReversalOutcome =
  | { outcome: "reversed" | "replayed"; conversionId: string }
  | {
      outcome:
        "not_found" | "already_reversed" | "evidence_reused" | "input_invalid";
    };

export interface CrmLeadPort {
  readLeadState(
    tx: Bun.SQL,
    tenantId: string,
    leadId: string
  ): Promise<CrmLeadState | null>;

  /**
   * The ids of the leads ACTIVELY linked to a contact (Issue #1485 O2,
   * ADR-0187 section 3). READ-ONLY, ids only, no access check (a system caller
   * under the tenant context, like the rest of the port).
   *
   * "Active" means the `contact_link_evidence` row is neither revoked nor
   * erased AND the lead is open (not merged, not anonymised, not soft-deleted),
   * in this tenant. A contact with no active link yields an EMPTY list, which
   * is not an error. The match is the exact `(channelAccountId, contactRef)`
   * pair of a recorded link: never a username, a display name or any fuzzy
   * match (ADR-0148 invariant I7). The list is ordered by id (a stable lock
   * order for the caller) and capped.
   */
  listLeadIdsLinkedToContact(
    tx: Bun.SQL,
    tenantId: string,
    channelAccountId: string,
    contactRef: string
  ): Promise<string[]>;

  /**
   * One keyset page of the ACTIVE contact links (Issue #1485 O2, ADR-0187 slice
   * S3, port 1.2.0): the live `contact_link_evidence` rows (neither revoked nor
   * erased) whose lead is open (not merged, not anonymised, not soft-deleted),
   * as `(leadId, channelAccountId, contactRef)`, ordered by
   * `(channelAccountId, contactRef)`. READ-ONLY, ids and the opaque reference
   * only, no access check (a system caller under the tenant context).
   *
   * It exists so that a caller that must look at the contacts of live leads
   * (the consent sweep of `crm_follow_up`) never reads a lead table itself: what
   * "active" means stays in ONE place, shared with
   * {@link CrmLeadPort.listLeadIdsLinkedToContact}. `after` is the last key of the
   * previous page (`null` for the first); the page holds at most `limit` links
   * (capped), and `next` is the key to continue from, or `null` at the end. A
   * live contact links to at most one lead per channel account, so the key is
   * unique among live links.
   */
  listActiveContactLinks(
    tx: Bun.SQL,
    tenantId: string,
    request: {
      after: { channelAccountId: string; contactRef: string } | null;
      limit: number;
    }
  ): Promise<{
    links: { leadId: string; channelAccountId: string; contactRef: string }[];
    next: { channelAccountId: string; contactRef: string } | null;
  }>;

  confirmConversion(
    tx: Bun.SQL,
    tenantId: string,
    actorTenantUserId: string,
    request: CrmLeadConversionRequest,
    correlationId?: string | null
  ): Promise<CrmLeadConversionOutcome>;

  reverseConversion(
    tx: Bun.SQL,
    tenantId: string,
    actorTenantUserId: string,
    request: CrmLeadReversalRequest,
    correlationId?: string | null
  ): Promise<CrmLeadReversalOutcome>;
}
