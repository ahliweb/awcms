/**
 * `website_submission` (Issue #2340, ADR-0155 addendum of 26 December 2026): how
 * another module withdraws ONE website submission without a person pressing a
 * button, and finds the submissions that carry one of a contact's values.
 *
 * `website_engagement` PROVIDES it. A module that uses it declares it in its own
 * descriptor (`capabilities.consumes`, `providedBy: "website_engagement"`), and
 * its composition root (a route or a job script) gets the port from:
 *
 *   - `src/lib/retention/website-submission-withdrawal.ts` (binds the real
 *     legal-hold guard; reads no key, so a job needs no new variable);
 *   - `src/lib/retention/website-submission-lookup.ts` (needs the module's key
 *     rings; runs on a request, never in a job).
 *
 * Neutral ground: this file imports nothing from any module.
 *
 * ## Both methods
 *
 * - `tx` is the CALLER's transaction, READ COMMITTED (the default), and must
 *   already be scoped to `tenantId`: another scope, or none, throws. Nothing is
 *   opened or committed here. If the caller rolls back, the erasure, the event and
 *   the audit row go with it.
 * - Every answer that is not a success leaves the transaction usable. A database
 *   error throws.
 * - `held` and `refused` write no audit row. The caller records them where its
 *   own request or task is kept: the erasure was asked for and did not happen.
 * - A caller that is not declared is one line in the log, with its module key.
 * - No access check: the caller's own module has decided that this may happen.
 *   `requestingModule` is a DECLARATION, checked against the descriptors and
 *   written to the audit log. It is not a lock: code in the same process could
 *   name another module. The database role is what bounds a caller.
 */

/**
 * The aggregate type of the submission events `website_engagement` records
 * (`received`, `withdrawn`). A reader of those events filters by it, so the
 * producer and every reader take it from here. The database function
 * `awcms_inbox_conversations_state_provenance` holds the same value
 * (`sql/1550`).
 */
export const WEBSITE_SUBMISSION_AGGREGATE_TYPE =
  "website_engagement.submission";

/**
 * Why the SYSTEM withdraws a submission. A list of its own: a person cannot pick
 * one of these, and the system cannot use a person's reason. Also a CHECK and a
 * worker policy in `sql/1025`.
 *
 * - `consent_not_confirmed`: a consent the controller needs, such as a
 *   guardian's, was not confirmed within the time the controller set.
 * - `erasure_request_executed`: a module carries out an erasure request that it
 *   has accepted.
 */
export const SYSTEM_WITHDRAWAL_REASONS = [
  "consent_not_confirmed",
  "erasure_request_executed"
] as const;
export type SystemWithdrawalReason = (typeof SYSTEM_WITHDRAWAL_REASONS)[number];

export type WithdrawSubmissionBySystemInput = {
  tenantId: string;
  submissionId: string;
  reason: SystemWithdrawalReason;
  /** The key of the module that asks. Named in the audit row. */
  requestingModule: string;
  correlationId?: string | null;
};

export type WithdrawSubmissionBySystemResult =
  /** Contact details, hashes and masked values are gone; one event, one audit row. */
  | { outcome: "withdrawn" }
  /** By anyone, for any reason. The first actor and reason stand; nothing is written. */
  | { outcome: "already_withdrawn" }
  /** Unknown, malformed, removed by retention, or another tenant's: one answer. */
  | { outcome: "not_found" }
  /** A legal hold covers the submissions of this tenant. Ask again after it is released. */
  | { outcome: "held" }
  | {
      outcome: "refused";
      reason: "REASON_NOT_ALLOWED" | "CALLER_NOT_DECLARED";
    };

export type WebsiteSubmissionWithdrawalPort = {
  /**
   * Withdraws and ERASES one submission. It cannot be undone.
   *
   * Keep the transaction short: asking for a legal hold takes the tenant's shared
   * retention lock until it ends. The hold is enforced here, in code: the
   * database does not refuse an erasure of a held row.
   *
   * A lead that was made from the submission is NOT erased. That is an operation
   * of `crm_leads`.
   */
  withdrawBySystem(
    tx: Bun.SQL,
    input: WithdrawSubmissionBySystemInput
  ): Promise<WithdrawSubmissionBySystemResult>;
};

/** The most values one lookup takes, e-mail addresses and numbers together. */
export const SUBMISSION_LOOKUP_MAX_VALUES = 10;
/** The most ids one lookup answers. */
export const SUBMISSION_LOOKUP_MAX_RESULTS = 500;

export type FindSubmissionsByContactInput = {
  tenantId: string;
  /**
   * EVERY written form to search, at most `SUBMISSION_LOOKUP_MAX_VALUES` with
   * `phones`. A number is searched as given, after the same cleaning as at
   * intake (spaces and punctuation go, a leading `+` or `0` stays): `0812...`,
   * `62812...` and `+62812...` are three values. This port derives none of them
   * from another, because that needs a country, and a wrong guess would name a
   * stranger's submission.
   */
  emails?: readonly string[];
  phones?: readonly string[];
  /** The key of the module that asks. Named in the audit row. */
  requestingModule: string;
  /** The person on whose request this runs, when there is one. The audit row's actor. */
  actorTenantUserId?: string | null;
  correlationId?: string | null;
};

export type FindSubmissionsByContactResult =
  /** Every submission that carries one of the values; empty means there is none. */
  | { outcome: "found"; submissionIds: string[] }
  /**
   * There may be MORE than these. `truncated`: over
   * `SUBMISSION_LOOKUP_MAX_RESULTS` match; withdraw these, then ask again.
   * `unsearchable`: the tenant has rows hashed under a key that this deployment
   * no longer has, so nobody can tell whether they match. Never report the
   * person's request as complete on this answer.
   */
  | {
      outcome: "found_incomplete";
      submissionIds: string[];
      truncated: boolean;
      unsearchable: boolean;
    }
  /** The key rings are missing or refused. Not the same as "none". */
  | { outcome: "misconfigured" }
  /** No value, too many, or one that intake would not have accepted. Nothing was searched. */
  | { outcome: "invalid_contact" }
  | { outcome: "refused"; reason: "CALLER_NOT_DECLARED" };

export type WebsiteSubmissionLookupPort = {
  /**
   * The ids of the submissions carrying one of these values, oldest first. They
   * are not proven to be one person's: a number can be shared. Ids only: no name,
   * no contact, no message, and nothing is decrypted.
   *
   * One audit row per search, also when nothing is found, with the number of
   * matches and never a value or an id. Commit before using the ids: a rollback
   * takes the audit row away, and the search would leave no trace.
   *
   * Only for `awcms_app`. A job (`awcms_worker`) may not read a hash, so there
   * this throws. A withdrawn submission has no hash and is not found.
   */
  findIdsByContact(
    tx: Bun.SQL,
    input: FindSubmissionsByContactInput
  ): Promise<FindSubmissionsByContactResult>;
};
