/**
 * How much an approved erasure executes — Issue #1834 (epic #1397), on top of
 * ADR-0094.
 *
 * ADR-0094's erasure answers for the WHOLE person: every module's
 * `subjectData` descriptor. That is right for a person who asks to be forgotten
 * and wrong for a retention clock. The owner's policy of 6 December 2026 is per
 * CLASS of data ("Identitas & akun": anonymise 90 days after the account is
 * deactivated); comments, form drafts, media and analytics have their own
 * classes and their own clocks. A retention proposal that, once approved, also
 * erased the person's comments would be the sweep deciding something the owner
 * never decided.
 *
 * So a request carries a `scope`, and the executor is handed only the
 * descriptors that scope names. `full` is the existing behaviour, unchanged;
 * `account_class` is the two modules that own the account and the person record.
 * The executor itself (`runSubjectErasure`) is not touched: this only chooses
 * which descriptors reach it.
 *
 * Pure, so the choice is testable without a database.
 */
import type { SubjectDataDescriptor } from "../../_shared/module-contract";
import { buildSubjectPlan, erasureTargets } from "./subject-data-plan";

export const SUBJECT_REQUEST_SCOPES = ["full", "account_class"] as const;
export type SubjectRequestScopeKey = (typeof SUBJECT_REQUEST_SCOPES)[number];

/**
 * The modules that own the "Identitas & akun" class: `identity_access` (the
 * account, its sessions, external identity links, invitations) and
 * `profile_identity` (the person record, its identifiers and entity links).
 * Every `subjectData` descriptor of these two modules is in the class, so the
 * class cannot drift from the descriptors: a descriptor added to either module
 * is in the scope the moment it is declared, and a table in any OTHER module is
 * not.
 */
export const ACCOUNT_CLASS_OWNER_MODULES: readonly string[] = [
  "identity_access",
  "profile_identity"
];

export function descriptorsForScope(
  descriptors: readonly SubjectDataDescriptor[],
  scope: SubjectRequestScopeKey
): SubjectDataDescriptor[] {
  if (scope === "full") {
    return [...descriptors];
  }

  return descriptors.filter((descriptor) =>
    ACCOUNT_CLASS_OWNER_MODULES.includes(descriptor.ownerModuleKey)
  );
}

export type ErasurePreviewRow = {
  key: string;
  tableName: string;
  erasure: "anonymize" | "hard_delete" | "status_transition_then_purge";
};

/**
 * The tables an approved request of this scope would WRITE, for the checker's
 * screen (Issue #1834, review round 1): a checker who approves a retention
 * proposal should see what the approval will touch, the way the requester of a
 * person's erasure is shown `wouldWrite`.
 *
 * The answer does not depend on WHO the subject is (the plan's targets come from
 * the descriptors, and the ids only fill in the predicate), so placeholder ids
 * are enough and no database is read. The real run is
 * `buildSubjectPlan` + `erasureTargets` over the same descriptors, so the preview
 * cannot describe a different set than the executor receives.
 */
export function erasurePreviewForScope(
  descriptors: readonly SubjectDataDescriptor[],
  scope: SubjectRequestScopeKey
): ErasurePreviewRow[] {
  const placeholder = "00000000-0000-0000-0000-000000000000";
  const plan = buildSubjectPlan(descriptorsForScope(descriptors, scope), {
    tenantId: placeholder,
    tenantUserId: placeholder,
    identityId: placeholder,
    profileId: placeholder
  });

  return erasureTargets(plan).map((entry) => ({
    key: entry.key,
    tableName: entry.tableName,
    erasure: entry.erasure as ErasurePreviewRow["erasure"]
  }));
}
