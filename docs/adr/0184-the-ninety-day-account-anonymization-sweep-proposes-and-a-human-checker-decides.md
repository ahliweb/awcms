🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0184-the-ninety-day-account-anonymization-sweep-proposes-and-a-human-checker-decides.id.md)

# ADR-0184 — The 90-day account anonymisation sweep PROPOSES, and a human checker decides

- **Status:** Proposed
- **Date:** 2026-12-07
- **Decision maker:** the owner, for the open decisions below. The policy itself (class "Identitas & akun": kept while the account is active, anonymised 90 days after it is deactivated, through ADR-0094) was decided by the owner on 2026-12-06 and recorded on Issue #1397. This ADR records how the sweep is built under that policy and which question the policy did not answer.
- **Builds on:** [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) (Decision 3: an erasure is maker/checker), [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.md) (`anonymizedColumns`), [ADR-0182](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.md) (five value columns on the identifier table), [ADR-0087](0087-mfa-moves-to-the-principal.md) (the principal is global and is not touched).
- **Related:** Issue [#1834](https://github.com/ahliweb/awcms/issues/1834), epic [#1397](https://github.com/ahliweb/awcms/issues/1397).

## Context

The owner's retention table keeps the identity and profile records while the account is active and anonymises them 90 days after it is deactivated. Three facts shape the build:

1. **There was no reliable deactivation time.** `awcms_tenant_users` has no `deleted_at`; a deactivation is `status = 'inactive'`, written by three paths (the admin API, the delegated-access API and `awcms_expire_delegated_access_grants`, a SECURITY DEFINER function). `updated_at` is moved by unrelated edits.
2. **ADR-0094 makes an erasure maker/checker.** Its executor is only reachable through a request that one person opens and a different person decides, and the database refuses a decision by the maker. A sweep that anonymised on its own would be a second path around that checker.
3. **The ADR-0094 executor erases the whole person** (every module's `subjectData` descriptor). The owner's decision is per CLASS: comments, drafts, media and analytics have their own classes and clocks.

## Decision

1. **The clock is a column the database derives.** `awcms_tenant_users.deactivated_at` (sql/880) is written only by a BEFORE trigger that derives it from `status` on every insert and update: stamped when a row becomes inactive, kept while it stays inactive (a statement cannot back-date or reset it), cleared on reactivation. A CHECK ties `status = 'inactive'` to a non-null clock. Rows already inactive when it landed start counting at the migration time, not from a guess (fail-safe: nobody is due earlier than 90 days after the release).
2. **The sweep proposes; it never erases.** A scheduled job (`data-lifecycle:retention-anonymization:propose`, as `awcms_worker`) calls `awcms_propose_retention_anonymizations` (sql/881), a narrow SECURITY DEFINER function that opens a `pending_approval` erasure request in the existing `awcms_subject_requests` ledger for each account that is due. The request has `origin = 'retention_sweep'`, no maker (`requested_by` is NULL; a CHECK allows that for this origin only) and `scope = 'account_class'`. A human holding `data_lifecycle.subject_erasure.approve` decides it through the ordinary decide endpoint. Nothing else runs an erasure.
3. **"Due" is defined once, in the database** (`awcms_retention_anonymization_eligible`): inactive for at least 90 days on the database clock; not the last administrator (the rule `setTenantUserStatus` applies, over the same active-grant join as `activeRoleGrants`); no active legal hold that reaches the class (a tenant-wide hold, or one on an `identity_access.*` or `profile_identity.*` descriptor; holds are per descriptor, not per person, so the class waits as a whole); no completed erasure of that person; and, for the sweep, no pending request and no sweep request already opened in this deactivation episode (a rejected proposal is not re-opened every night).
4. **Approval re-checks, and executes only the class.** The decide endpoint asks the same function again for that one account (after a SHARE lock on the membership row) before the claim writes anything, and refuses a proposal that is no longer due with `409 SUBJECT_NOT_DUE`. An approved `account_class` request hands the executor only the `identity_access` and `profile_identity` descriptors. The `awcms_tenant_users.id` is never rewritten.
5. **Privilege.** The worker gets EXECUTE on two functions and no new table privilege. Their owner is a NOLOGIN, memberless role (`awcms_retention_proposer`) holding column-scoped SELECT on the seven tables the predicate reads and column-scoped INSERT of seven proposal columns of the ledger, no UPDATE, no DELETE; both functions refuse a tenant other than the transaction's. `security:readiness` pins the trigger and both functions exactly, holds the role to its reviewed privileges, and probes the whole behaviour (89 versus 91 days, the last administrator, another tenant) as the worker in a rolled-back transaction.

## Alternatives considered

- **An autonomous sweep that runs the erasure itself.** Rejected as built here: it removes ADR-0094's checker for an irreversible act without the owner having said so. It is the first open decision below. Everything built here (clock, due-list, re-check, scope) is reused unchanged if the owner chooses it.
- **A service-account maker.** A fictional tenant user posing as the requester would put a fiction in the one table whose purpose is to say who asked.
- **Clock from `updated_at`.** Moved by unrelated edits, and an irreversible step must not rest on a value another writer can move.
- **Rows already inactive start at `updated_at`.** Reaches the policy sooner but trusts the value above; it can mass-propose on the release day.

## Consequences

- A person has to approve each proposal. The inbox (`/admin/subject-requests`) shows the request with "Retention sweep (automatic)" as the maker.
- `awcms_subject_requests.requested_by` is NULLable for the first time; every reader treats it as nullable.
- Accounts deactivated before the release are anonymised no earlier than 90 days after it.

## Open decisions (owner)

1. **Waive the checker for this class?** Recommendation: **no**, keep it. Add a bulk-approve action to the inbox instead if volume makes one-by-one approval a burden. A waiver would be a new ADR superseding this one's Decision 2.
2. **Profiles and identifiers with no account.** A registered customer or supplier profile soft-deleted for 90 days, or one identifier soft-deleted on its own, has no tenant user and so no ADR-0094 request; it is NOT covered by this sweep (the profile of an ACCOUNT is, through the account's approval). Recommendation: a separate sub-issue that anonymises them autonomously, because the soft delete (permissioned, audited, restorable) is the human act and there is no subject request to approve; the worker would act through a narrow definer function with a RESTRICTIVE floor on `deleted_at`.
3. **Accounts inactive before the release.** Recommendation: keep the migration-time start. Alternative: `updated_at`, which can only be later than the true deactivation but is not a trustworthy clock.
4. **Legal-hold granularity.** Holds are per descriptor; the class waits for the whole tenant under any hold that reaches it. Recommendation: keep it (fail-closed) until a per-person hold exists.
