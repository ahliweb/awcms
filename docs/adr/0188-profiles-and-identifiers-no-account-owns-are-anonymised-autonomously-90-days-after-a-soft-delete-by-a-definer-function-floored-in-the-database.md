🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0188-profiles-and-identifiers-no-account-owns-are-anonymised-autonomously-90-days-after-a-soft-delete-by-a-definer-function-floored-in-the-database.id.md)

# ADR-0188 — Profiles and identifiers no account owns are anonymised AUTONOMOUSLY, 90 days after a soft delete, by a definer function floored in the database

- **Status:** Accepted (2026-12-08)
- **Date:** 2026-12-08
- **Decision maker:** the owner. Policy: class "Identitas & akun" (Issue #1397, 2026-12-06): kept while the record is live, anonymised 90 days after a soft delete. How this sub-issue is built: decided by the owner on 2026-12-07 ±16:00 WIB through a choice dialogue, option "Sub-isu: anonimisasi otonom", recorded in the body of Issue #1843.
- **Builds on:** [ADR-0184](0184-the-ninety-day-account-anonymization-sweep-proposes-and-a-human-checker-decides.md) (§Owner decisions 2 left profiles and identifiers with no account to a sub-issue; the clock, the "due" function and the role pattern are reused), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) and [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.md) (the columns and the sentinel an erasure writes), [ADR-0182](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.md) (five value columns on the identifier table).
- **Does not amend** ADR-0184: the account class still PROPOSES and a human checker decides. This ADR records the one class the owner chose to run without a checker, and why the difference is safe.
- **Related:** Issue [#1843](https://github.com/ahliweb/awcms/issues/1843), epic [#1397](https://github.com/ahliweb/awcms/issues/1397).
- **Amended:** 2026-12-27 by [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md), see the amendment at the end.

## Context

A profile that is soft-deleted (`awcms_profiles.deleted_at`: a customer, supplier or other party) and an identifier soft-deleted on its own (`awcms_profile_identifiers.deleted_at`) are not an account. The ADR-0094 request ledger is keyed on a tenant user, so the account sweep of ADR-0184 cannot reach them. The owner decided: the soft delete (permissioned, audited, restorable) is the human act; after 90 days the anonymisation runs on its own, with no checker.

That is a deliberate difference from the account class, so the build has to make the difference small. Three facts:

1. **The record is already gone from every reader.** A soft-deleted profile is hidden by every query that filters `deleted_at IS NULL`; what remains is the names and identifier values, which this change overwrites. Nobody is erased: no login, session, grant or membership is touched.
2. **`softDeleteParty` does not cascade.** A deleted party's identifiers stay live (`deleted_at IS NULL`). Identifiers therefore have to follow a due profile, or the identifier values would survive the profile.
3. **A grant says which columns, not which values.** An autonomous writer must be bounded by the database, not by a function body someone can later edit.

## Decision

1. **"Due" is one SQL function** (`awcms_retained_profile_eligible`, `sql/940`), read by the job, its dry run and the anonymiser, so the three cannot disagree. A **profile** is due when `deleted_at` is at least 90 days old on the DATABASE clock, no `awcms_identities` row refers to it, and its names are not already erased. An **identifier** is due when it was soft-deleted itself at least 90 days ago, or its profile is due by the rule above, and its five value columns are not already erased. An identifier soft-deleted on its own is anonymised even on an account's profile (the owner's policy for the identifier); a profile an account refers to is never touched by this job, because the account's approved erasure of ADR-0184 covers it.
2. **Rows are matched through the row's own id, never through an actor stamp.** `created_by`, `updated_by`, `deleted_by` and `restored_by` say who touched a row, not whose it is; erasing the member of staff who deleted a supplier must not touch the supplier (the HIGH-1 lesson of #1842, which is why the executor writes `kind: "subject"` columns only). The anonymiser selects by `awcms_profiles.id` and `awcms_profile_identifiers.id`.
3. **What is written is exactly what the ADR-0094 executor writes.** Profile: `display_name` and `legal_name` become `[erased]`. Identifier: `normalized_value`, `masked_value` and `value_encrypted` become `[erased]`; `value_hash` and `value_hash_keyed` become `[erased]:<uuid>` (each under a partial unique index, ADR-0108). All five columns of ADR-0182 are overwritten together, in one statement, so there is no state with the plaintext gone and the ciphertext beside it. `risk_level` and `verification_status` stay (CHECK-constrained enums that identify nobody once the name is gone). `awcms_profile_entity_links` is not touched: the row is an association with no name or value.
4. **A legal hold pauses all of it.** Any active hold with no descriptor key, or on a `profile_identity.*` descriptor, makes the due list empty for the tenant (fail closed, per descriptor and not per person, as ADR-0184 Decision 3).
5. **Privilege: the floor is in the database.** The functions are SECURITY DEFINER, owned by the NOLOGIN, memberless role `awcms_profile_anonymizer`. Its UPDATE is column-scoped to the overwritten columns plus `updated_at`, and does not include `deleted_at`, the clock the floor rests on (the retention floor must not depend on a column the restricted role can write). RESTRICTIVE policies bound it: SELECT/UPDATE only on rows soft-deleted 90 days or more (an identifier also through its profile), and UPDATE WITH CHECK only the sentinel values and `updated_at = now()`. `awcms_worker` gets EXECUTE on the two functions and NO table privilege; `awcms_app` gets neither function. Both functions refuse a tenant other than the transaction's, each with its own guard (an empty target scan would otherwise never evaluate the other function's guard and a wrong tenant id would read as "nothing to do").
6. **Bounded, without starvation.** Each pass reads at most `p_limit` (clamped to 1000) rows of each kind, oldest first, and filters in SQL only rows that will be processed (an erased row is no longer due), so a backlog above the limit drains over passes. The job loops passes per tenant to a ceiling and reports `partial` if it hits it; a failure in one tenant never stops the others.
7. **Audit.** One audit row per tenant per pass with the COUNTS of profiles and identifiers overwritten, never a name, address or identifier.
8. **`security:readiness`** pins both functions exactly (body, owner, executors, `search_path`), the four RESTRICTIVE policies to their exact canonical expressions, and the owner role's privileges to the reviewed column list, and probes the whole behaviour in a rolled-back transaction: 89 versus 91 days, an account's profile, a legal hold and the floor as the owner role, each with a positive control.

## Alternatives considered

- **Propose and let a checker decide, as the account class does.** Rejected by the owner for this class: there is no request in the ledger for a party, and the soft delete is already the human decision. Everything reused from ADR-0184 stays reusable if the owner ever reverses this.
- **A row-level trigger or a purge by `awcms_worker` directly.** A direct UPDATE grant on the profile tables to the worker would let a compromised worker rewrite every name, whatever the policy; the definer function plus a floored owner role keeps the worker's reach at "call two functions".
- **Matching through the ADR-0094 subject descriptors.** Those are keyed on a person (a tenant user, an identity or a profile of an account); this class has no person to resolve.

## Consequences

- A soft-deleted party or identifier that was never restored loses its names and values 90 days later, with no human step. A restore inside the 90 days clears `deleted_at`, and the row is no longer due.
- Rows soft-deleted before the release are anonymised on the first pass after it if they are already past 90 days (their `deleted_at` is an existing, human-set fact, unlike the account clock of ADR-0184 which had to start at the migration). The owner has been told this in Issue #1843; the dry run (`--dry-run`) shows the count first.
- The behaviour is covered by `tests/integration/retained-profile-anonymization.integration.test.ts` and the readiness probe, and the floors are exercised AS the owner role.

## Review hardening (independent review of PR #1867, 2026-12-08)

1. **A profile a live record still refers to is NOT due (fail-closed boundary set by the orchestrator).** The owner's decision is autonomy for a soft-deleted profile that no account owns. It does not say that a supplier, an employment or a WhatsApp message may have its displayed name rewritten under it. So a profile is excluded while any of these holds a live reference, and the identifiers of such a profile do not follow it: `awcms_identities` (any row), `awcms_procurement_suppliers` and `awcms_hr_employments` (rows not soft-deleted), `awcms_whatsapp_messages` and `awcms_profile_entity_links` (any row). The list is `src/modules/data-lifecycle/domain/retained-profile-referrers.ts`; an integration test and a `security:readiness` check derive every foreign key to `awcms_profiles` from the catalogue and fail when one is neither registered nor reasoned away (the self-reference `merged_into_profile_id` is reasoned away: nothing writes it and the owner role cannot see live profiles). Statutory retention of payroll and tax records is NOT covered by this job; their own tables keep their own rules, and this exclusion only stops the job from rewriting a name those records still display. An identifier soft-deleted on its own stays due even on a referenced profile (the owner's policy for the identifier).
2. **The floor carries the exclusions.** The two RESTRICTIVE UPDATE policies now also require no live referrer and no active legal hold (the predicate of `sql/881`), so an edited function body still cannot write a referenced profile or write during a hold. `security:readiness` pins the new expressions exactly and probes both (positive and negative); the owner role's SELECT is widened only by the minimal columns of the referrer tables.
3. **A restore of an anonymised profile is refused.** `POST /api/v1/profiles/{id}/restore` answers `409 PROFILE_ANONYMIZED` for a soft-deleted profile whose names are the erasure sentinel (the restore would resurrect a live profile called `[erased]`; the names cannot be recovered). A restore inside the 90 days is unchanged.
4. **Smaller points.** The anonymiser calls the due list once per pass; an index `(tenant_id, deleted_at)` serves the identifier sweep; the owner role is in `DEFINER_OWNER_ROLES`; the readiness check rejects any policy that names the owner role other than the four reviewed RESTRICTIVE ones (a PERMISSIVE policy would widen it). The audit row carries counts only on purpose (names and identifiers are personal data). A tenant that is not `active` (for example suspended) is skipped by the job, like every tenant batch job in this repo.

## Owner decision of 2026-12-08 (choice dialogue): "wait for the operator's dry run"

The release-day backlog question is decided: the job ships REGISTERED BUT NOT ACTIVE. Its schedule is `{ mode: "cron", backlog: "review-before-first-run", backlogNote }` (the existing mechanism of `ModuleJobSchedule`), so `jobs:crontab:generate` renders its line COMMENTED OUT, with the reason, in `ops/awcms-jobs.crontab`, and `jobs:crontab:check` counts it under "awaiting a first-run review". Installing the crontab cannot fire the first mass overwrite.

**Activation procedure (operator, per deployment):**

1. Run `bun run data-lifecycle:retained-profile-anonymization:run --dry-run` and read the per-tenant counts (a tenant that hits the counting cap reports a lower bound). Restore any row that should be kept FIRST (a restore inside the window clears `deleted_at`).
2. Place a legal hold on the `profile_identity` class for any tenant whose rows must be kept for a reason the soft delete does not capture.
3. Uncomment the line in the installed crontab (do not edit the generated file's commented line in the repo to enable it for everyone; to enable it by default, change the descriptor to `backlog: "bounded"` in a reviewed change).
4. After the first run, check the audit row `retained_profile.anonymized` against the dry-run counts.

## Open decisions

None. (Recommendation recorded and implemented: the 90-day rule applies to an identifier soft-deleted on its own even when its profile belongs to an account, as the policy text reads.)

## Amendment 2026-12-27 — people who can be reached are told (ADR-0201)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-27 (ADR-0201).
- This is the project's own reading of the law, not legal advice: [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md).

- From 16 January 2027, PP 33/2026 Pasal 87(3) and (5) ask for a notice before **and** after an erasure at the end of a retention period. The sweep of this ADR sends none.
- A profile here belongs to no account. When it has a usable address, the person gets a notice before and after; when it has none, the permanent privacy notice names the 90 days. The second half is an inference. **Built** (#2405), see the next amendment. The 90 days do not change.

## Amendment 2026-12-27 — how the notices are built (#2405)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-27: somebody who cannot be told is erased on time ("Hapus tepat waktu"), and all other automatic erasures are named in the privacy policy only ("Cukup kebijakan privasi"). The rest is the design of the build.

1. **The erasure waits for the notice, in the database.** `sql/1191` creates `awcms_retained_profile_eligible` again and adds two RESTRICTIVE UPDATE policies (six in total). A profile is erased only when the notice before was queued at least 72 hours ago, or when the transaction itself found that the person cannot be told; in both cases the notice after is recorded in the same transaction. The identifiers of a profile go with or after it, because the notice after needs the address.
2. **What this changes in Decisions 5 and 6.** The first run after the release no longer erases somebody who has an e-mail address: it tells that person, and a run 72 hours later erases. The worker still has no privilege on the profile tables.
3. **One record per deletion.** `awcms_data_lifecycle_erasure_notices` (`sql/1190`) holds the profile id, the outcome before and after, and times of the database clock; no name and no address. A profile that is restored and deleted again gets a new record and a new notice.
4. **One function queues the mail.** `awcms_record_profile_erasure_notice` (SECURITY DEFINER, owner `awcms_erasure_notifier`, NOLOGIN) reads the address, the language and the contact itself, writes the record and puts the mail into the queue. A trigger on `awcms_email_messages` keeps the two mail categories for that owner. So `data_lifecycle` writes one row into a table of `email`, through this one function and not in code; the text belongs to `email` and a tenant cannot change it.
5. **A cost.** While the job of the notices does not run, the sweep itself tells people and waits, so an erasure comes later than 90 days. `security:readiness` warns when a profile is past 91 days.
6. **No off switch.** `EMAIL_ENABLED` is enough. A job warns when nobody of a run was told because e-mail is off.
7. **What the database takes from the job.** It holds the 72 hours only after an e-mail was queued. `suppressed` and `email_off` are the word of the job; it sees itself a missing address, an organization that is not active, and a profile that is an organization (`not_a_person`: no e-mail).
8. **The address leaves the mail queue.** `awcms_clear_erasure_notice_mail` (same owner) overwrites address and variables of the two e-mails with `[erased]`, once the profile is erased and the e-mail has its final state; a legal hold on the mail table wins. Before that, it cancels a first e-mail that still waits, in the transaction that erases, and any of the two that still waits 7 days after the erasure, also under a hold, because the row and its text stay. It leaves an e-mail that a dispatcher holds under a live lease. Both jobs call it. The role may change a status to `cancelled` only, and only for mail of an erased person. The keyed hash stays with the row until the 90-day purge of the queue, and the notice record stays as proof. The e-mails do not name the person.
9. **A notice cannot be cancelled.** The mail guard also refuses to move a message out of the two categories, and the cancel endpoint answers `409 ERASURE_NOTICE_NOT_CANCELLABLE`: otherwise the 72 hours would run for somebody who was not told.
