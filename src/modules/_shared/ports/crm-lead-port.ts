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
 * ## Opaque ids only, with TWO exceptions (ADR-0153 L6)
 *
 * The port carries ids, stage categories, source kinds and opaque references.
 * It returns no name and no note: a caller that needs them reads the lead
 * through the HTTP surface under its own permission. Two methods answer a
 * contact value: `resolveContactDestination` (1.3.0, Issue #2336), inside a
 * request, and `listLeadsNearingErasure` (1.6.0, Issue #2378), for one job.
 * Their text says what the caller owes for it.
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
  /**
   * When the retention sweep erased the name and the contact points of this
   * converted lead (1.5.0, Issue #2338), else `null`. The lead stays `open`.
   * `null` again once the relationship is reported active, or on anonymisation.
   */
  identityErasedAt: Date | null;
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

export type CrmLeadRelationshipEndRequest = {
  /** The live conversion the relationship began with. */
  conversionId: string;
  /** When it ended; `null` = it is active (again). Never in the future. */
  endedAt: Date | null;
  /** The replay key of this report. `A-Za-z0-9._:-`, at most 128 characters. */
  changeRef: string;
  /** When the change happened at the authority: the order of the reports. */
  occurredAt: Date;
};

export type CrmLeadRelationshipEndOutcome =
  | {
      /** `unchanged`: the same end as stored; only the replay key and the order moved. */
      outcome: "recorded" | "unchanged";
      leadId: string;
    }
  | {
      outcome:
        | "replayed"
        /** The stored replay key, with other content. */
        | "change_ref_reused"
        /** Not later than the last report. */
        | "stale"
        | "not_found"
        | "conversion_reversed"
        /** The lead was anonymised. */
        | "not_open"
        | "module_disabled"
        | "input_invalid";
    };

export type CrmLeadContactDestinationRequest = {
  leadId: string;
  /** A platform id is not a destination: its platform's own module sends. */
  kind: "email" | "phone";
  /** Needed when the lead has several live contact points of this kind. */
  contactPointId?: string;
};

export type CrmLeadContactDestination =
  | {
      outcome: "resolved";
      contactPointId: string;
      kind: "email" | "phone";
      /** The address or number in clear. PERSONAL DATA: see the method's text. */
      value: string;
    }
  | {
      /** Several live ones and no choice named. Ids only, newest first. */
      outcome: "ambiguous";
      contactPointIds: string[];
    }
  | {
      outcome:
        | "not_found"
        /** Merged (send to the survivor) or anonymised. */
        | "not_open"
        | "no_contact"
        | "input_invalid"
        | "keys_unavailable"
        | "undecryptable";
    };

/**
 * Where a page of {@link CrmLeadPort.listLeadsNearingErasure} ended. Pass it
 * back UNCHANGED: `dueAt` is text with the database's microseconds, which a
 * `Date` cannot hold.
 */
export type CrmLeadErasureCursor = { dueAt: string; leadId: string };

export type CrmLeadNearingErasure = {
  leadId: string;
  /**
   * What the sweep will do. `anonymize` and `anonymize_merged`: everything that
   * identifies the person goes. `erase_identity`: the name and the contact
   * points of a former customer go (Issue #2338).
   */
  action: "anonymize" | "anonymize_merged" | "erase_identity";
  /**
   * The sweep does not erase the data before this time, while its session is in
   * UTC (elsewhere it can be up to three days earlier at the end of a month). At
   * the end of a month a daily sweep can come up to four days later. Not a
   * promise: the lead drops out when it moves stage, or when a legal hold covers
   * the leads.
   */
  dueAt: Date;
  /** `dueAt` has passed and the sweep has not run yet: the notice is late. */
  overdue: boolean;
  /**
   * The newest live phone number, in clear. PERSONAL DATA: see the method's
   * text. `null`: tell the person another way (`noDestinationReason` says why).
   */
  destination: { contactPointId: string; kind: "phone"; value: string } | null;
  noDestinationReason: "no_live_phone" | "undecryptable" | null;
  /** More than one: the newest was chosen for you. */
  livePhoneCount: number;
};

export type CrmLeadsNearingErasure =
  | {
      ok: true;
      leads: CrmLeadNearingErasure[];
      /** `null` at the end. */
      next: CrmLeadErasureCursor | null;
    }
  | { ok: false; reason: "keys_unavailable" | "input_invalid" };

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

  /**
   * Of the given lead ids, those whose person is GONE from `crm_leads` (Issue
   * #2337, port 1.4.0): the lead is anonymized, or no lead with that id exists
   * in this tenant. READ-ONLY, ids only, no access check.
   *
   * For a module that keeps its own text about a lead and must drop it when the
   * lead's data is erased: an anonymization publishes no event, so ask on a
   * schedule. A soft-deleted lead is NOT in the answer, because it can be
   * restored. An id that is not a UUID is ignored. Order is not promised.
   */
  listErasedLeadIds(
    tx: Bun.SQL,
    tenantId: string,
    leadIds: readonly string[]
  ): Promise<string[]>;

  /**
   * Of the given lead ids, the former customers whose name and contact points
   * the retention sweep erased (`erase_identity`; Issue #2378, port 1.7.0): for
   * the notice AFTER the erasure. READ-ONLY, ids only, no access check, and for
   * the background role only: a request reads `readLeadState().identityErasedAt`.
   *
   * Such a lead stays `open`, so `listErasedLeadIds` does not name it. An
   * anonymised one is named there and not here: ask both.
   *
   * An id is answered only while nothing is left to erase. When staff enter a
   * name or a contact again, it drops out until the sweep has erased that too.
   *
   * No date is answered. Ask at least daily about the leads you told before the
   * erasure: a new id was then erased since your last question.
   *
   * Even a punctual daily job MISSES a person when, between the erasure and the
   * next question, the relationship is reported active, the conversion is
   * reversed, or a name or contact is entered again. In the first two cases
   * nobody tells them, although the erasure cannot be undone. In the third they
   * are told only after a next erasure, if there is one. Closing that needs a
   * mark that survives, which is not decided.
   *
   * At most 1,000 ids in one question; more throws a `RangeError`. A deleted lead
   * is answered too. An id that is not a UUID is ignored. Order is not promised.
   */
  listIdentityErasedLeadIds(
    tx: Bun.SQL,
    tenantId: string,
    leadIds: readonly string[]
  ): Promise<string[]>;

  /**
   * Where a message to this lead goes (Issue #2336, ADR-0153 addendum of 26
   * December 2026, port 1.3.0): the contact value in clear, for a PRODUCT
   * module that is about to send. The only answer of this port that carries
   * personal data.
   *
   * Only an adapter built with the key ring answers a value
   * (`crm-lead-contact-port-adapter.ts`, for the composition root of a route;
   * the files that may import it are a reviewed list). Any other adapter
   * answers `keys_unavailable`. It works for the request role only: the
   * background role has no right on these tables, so resolve while the request
   * runs and not in a job.
   *
   * ## The answer holds until your transaction ends
   *
   * The lead is locked `FOR SHARE`, so an anonymisation, a merge or a changed
   * contact point waits for your commit. Therefore:
   *
   * - commit BEFORE you send; never hold this lock over network I/O;
   * - call it before anything else in the transaction that locks `crm_leads`
   *   rows (the module's own writes lock the lead `FOR UPDATE`). A deadlock is
   *   still possible with other callers; SQLSTATE 40P01 is safe to retry.
   *
   * ## What the caller owes
   *
   * - **Authorize and audit.** The port does neither. Decide your actor's
   *   permission first, and record the send with the lead id and the contact
   *   point id, never the value.
   * - **Consent.** A contact point is not permission to write to somebody
   *   (ADR-0153 L11). Ask the channel's own consent ledger.
   * - **Never** put the value in an event, an audit row, a log, an idempotency
   *   record or a URL.
   * - **If you STORE it** (a send queue): encrypted under your own keys, with
   *   your own subject-data and retention descriptors, with `leadId` and
   *   `contactPointId` beside it so that it can be found again. The
   *   anonymisation of the lead cannot reach a copy it does not know, and it
   *   publishes no event today: ask `readLeadState` before each send and for
   *   what still waits, and erase the copy when the status is `anonymized`.
   *
   * A converted lead is answered like any open one: its person can still be
   * written to. A merged one is `not_open`: ask for the survivor.
   *
   * With several live contact points of the kind and no `contactPointId` the
   * answer is `ambiguous`: which number to write to is the caller's decision.
   */
  resolveContactDestination(
    tx: Bun.SQL,
    tenantId: string,
    request: CrmLeadContactDestinationRequest
  ): Promise<CrmLeadContactDestination>;

  /**
   * One page of the leads whose personal data the retention sweep erases within
   * 7 days, with one phone destination each (Issue #2378, ADR-0153 and
   * ADR-0189 addenda of 27 December 2026, port 1.6.0). For the ONE job of a
   * product module that tells people before their data is erased.
   *
   * Only `crm-lead-erasure-notice-adapter.ts` answers; any other adapter says
   * `keys_unavailable`. That adapter needs `CRM_LEADS_ENCRYPTION_KEYS`, and the
   * files that may import it are a reviewed list. It works for the background
   * role only, one tenant per transaction, and also while the module is switched
   * off, because the sweep does.
   *
   * The database decides who is answered: the leads for which the sweep's own
   * condition is first met within 7 days, or was met before. A lead further
   * away, under a legal hold or of another tenant cannot be asked for. The
   * erasure of free text on a converted lead is not announced.
   *
   * Ordered by due time; at most 100 a page (`limit` is capped). Start from
   * `null` in every run: a lead stays in the answer until the sweep has taken
   * it, so keep your own record of whom you told. One audit row with counts is
   * written for each page that is not empty.
   *
   * ## What the caller owes
   *
   * - **Commit before you send.** Never hold the transaction over network I/O.
   * - **Never** put the value in an event, an audit row, a log or a URL.
   * - **If you STORE it** (for the notice after the erasure, when the number is
   *   gone here): encrypted under your own keys, with your own retention and
   *   subject-data descriptors.
   * - **The notice after** the erasure (PP 33/2026, Pasal 87(3) and (5): no
   *   later than 72 hours after it): ask `listErasedLeadIds` for the anonymised
   *   leads and `listIdentityErasedLeadIds` for the former customers, at least
   *   daily.
   * - A lead whose `dueAt` is closer than your notice period, or past, is told
   *   late. The sweep does not wait for you.
   */
  listLeadsNearingErasure(
    tx: Bun.SQL,
    tenantId: string,
    request: { after: CrmLeadErasureCursor | null; limit: number }
  ): Promise<CrmLeadsNearingErasure>;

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

  /**
   * Report that the customer relationship behind a conversion ENDED, or is
   * active again (Issue #2338, ADR-0189 amendment of 26 December 2026, port
   * 1.5.0). For the module that owns the relationship: `crm_leads` cannot know.
   *
   * It is what starts the retention period of the lead's NAME and CONTACT
   * POINTS, for a tenant that set one. Without a report nothing is ever erased.
   * An erasure cannot be undone, so nothing happens for 30 days after a report
   * is stored; a correction within that time prevents it. `endedAt: null` is
   * therefore stored with the module switched off too: the sweep runs then.
   * After a restore from a backup, report again what changed since; the operator
   * places a legal hold until that is done.
   *
   * What the caller owes: authorize the actor against
   * `crm_leads.conversions.approve`, or pass `null` when no person decided it
   * (your own rule did). The change is audited HERE, with ids and dates only, so
   * `changeRef` must be an opaque id.
   *
   * It works on a connection of the request role only. A job or an event
   * consumer that runs as `awcms_worker` cannot call it: that role cannot write
   * a lead.
   */
  recordRelationshipEnd(
    tx: Bun.SQL,
    tenantId: string,
    actorTenantUserId: string | null,
    request: CrmLeadRelationshipEndRequest,
    correlationId?: string | null
  ): Promise<CrmLeadRelationshipEndOutcome>;
}
