/**
 * "Is the processing of this person's data restricted?" (Issue #2403,
 * ADR-0203). The question a module asks before it uses the data of a person for
 * one kind of processing. `data_lifecycle` answers it.
 *
 * Only a composition root (a route, a script, an integration test) imports the
 * adapter, `data-lifecycle/application/processing-restriction-port-adapter.ts`.
 */

/**
 * The kinds of processing that ask through this port. A module that starts to
 * ask adds its kind here and sets `asks` on the line of
 * `_shared/processing-coverage.ts`; a test compares the two.
 */
export type AskingProcessing =
  "location_verdict" | "commission" | "payroll_run";

/** UU PDP Pasal 41(2), PP 33/2026 Pasal 99(2): the three legal grounds. */
export const RESTRICTION_LEGAL_GROUNDS = [
  "law_forbids",
  "safety_of_others",
  "written_agreement"
] as const;
export type RestrictionLegalGround = (typeof RESTRICTION_LEGAL_GROUNDS)[number];

export type ProcessingRestrictionPort = {
  /**
   * Which of `profileIds` are restricted for `processing`: each such profile
   * with the id of the restriction in force, so that a decision made under one
   * restriction does not count under a later one.
   *
   * The answer holds until `tx` ends: the adapter takes a shared lock on each
   * person first, and applying a restriction waits for it. So do the work, or
   * the write, in the same transaction, after this call.
   *
   * It throws when it cannot tell. The caller then has to act as if the person
   * is restricted.
   */
  restrictedProfiles(
    tx: Bun.SQL,
    tenantId: string,
    profileIds: readonly string[],
    processing: AskingProcessing
  ): Promise<ReadonlyMap<string, string>>;
};
