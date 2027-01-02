🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md)

# ADR-0201 — The project reads the applicable law itself, and payroll records are kept until ten years after the employment ends

- **Status:** Accepted
- **Date:** 2026-12-27
- **Decision maker:** ahliweb (owner), decided 27 December 2026 through the standard choice dialog.
- **Amends:** [ADR-0128](0128-generic-procurement-supplier-receiving-transfer-module-admission.md), [ADR-0132](0132-hr-payroll-module-family-admission.md), [ADR-0136](0136-configurable-payroll-segregation-of-duties-mode.md), [ADR-0138](0138-geolocation-attendance-evidence-verdict-only-off-by-default.md), [ADR-0142](0142-subject-data-reaches-a-table-through-its-parent-row.md), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md), [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md), [ADR-0158](0158-starsender-adapter-conditions-that-differ-from-adr-0148-operator-attested-device-state-held-lanes-and-an-unapproved-acknowledgement-text.md), [ADR-0188](0188-profiles-and-identifiers-no-account-owns-are-anonymised-autonomously-90-days-after-a-soft-delete-by-a-definer-function-floored-in-the-database.md), [ADR-0189](0189-leads-past-their-retention-window-are-anonymised-autonomously-by-a-definer-function-floored-in-the-database-and-a-converted-lead-only-loses-its-free-text.md) and [ADR-0197](0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md), each only on the points in section 4.
- **Related:** Issues #957 to #961, #976, #1142, #1397, #1445, #1447 to #1450, #1477, #1635, #1675, #1698, #1857, #2378 and #2379; [`docs/awcms/legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md) (the answers, with articles and quotes).

> **This is the project's own reading of the law. It is not legal advice and not
> the opinion of an advocate.** No lawyer has reviewed it.

**Docs and governance only.** This ADR adds no code, migration, route or check.
What needs code is marked "decided, not built" and is not a safeguard until it is
built.

## Context

More than twenty issues and documents waited "for counsel". Nobody was appointed,
so the wait had no end, and the documents gave the impression that a law demanded
it. On 27 December 2026 the texts themselves were read. They answer most of the
questions. A smaller part leaves a choice to the controller or the owner. A few
points need a person: a name, a signature, a registration, a fact.

## Decision

### 1. How the project reads the law

1. The project reads the text of the law and writes the article, a short quote and
   the answer in one document,
   [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md). Other
   documents link to it.
2. A conclusion that the text does not state is marked as an **inference**.
3. A review by a lawyer is **optional**. No text that was read requires one for a
   DPIA, an addendum, a breach runbook, a processing agreement, a notice or a
   retention schedule. A controller or the owner may still ask for one.
4. Never claimed: that a lawyer reviewed anything, that a controller adopted
   anything, or that a deployment complies with the law.
5. The reading is repeated when PP 33/2026 takes effect (16 January 2027), when the
   authority issues a Peraturan Lembaga, when a regulation under UU 27/2026
   appears, or when a source is amended.

### 2. What the owner decided

1. **Payroll code may start.** Issues #957 to #961 may be built with the module off
   and without real data. The system must refuse to enable payroll before the
   controller has adopted **both** the DPIA and the addendum. The counsel row is
   optional. This replaces the earlier project rule that the code waits for a signed
   DPIA and a counsel review.
2. **Payroll records** are kept until 10 years after the end of the financial year in
   which the employment ended, then purged with a record of destruction.
3. **Every other open choice** takes the more careful option: the list is in section 4
   and in the reference document, marked "decided by the owner".
4. **#2378, decided separately** (about 11:20 WIB the same day): the leads due for
   erasure are known **7 days** ahead, so that the notice can be sent in time. This
   replaces the 96 hours chosen earlier that day. The text of a converted lead is not in
   the notice.
5. **Persons only:** the name of the data protection officer, every signature, the
   adoption of a DPIA, registrations and the facts of a deployment. No agent fills
   these in.

### 3. Retention periods

A legal hold stops every purge. "FY" is the financial year of the company.

| Data                                                         | Period                                                                                         | Basis                                                     | State                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------- |
| Payroll runs, lines, payslips, tax data, paid commission     | 10 years after the end of the FY in which the employment ended                                 | Owner; legal minimum KUP 28(11)                           | Decided, not built (#1447)                                              |
| Compensation facts and the quantities stored in run lines    | Same as payroll                                                                                | Owner                                                     | Decided, not built (#1447)                                              |
| Raw attendance rows, used for pay or not                     | 10 years after the end of the FY of the row                                                    | KUP 28(11); that they are basis documents is an inference | Floor built (#1447); no purge                                           |
| Payout accounts after retirement                             | As long as the payroll records that used the account; 180 days for one that never paid anybody | Owner, 31 December 2026 (#959)                            | The 180-day purge built (#959); the rest not built (#1447)              |
| Payroll rule versions                                        | As long as the longest-kept run that used them                                                 | Follows from the runs                                     | Decided, not built (#958)                                               |
| Identity fields that payroll rows need                       | Until the payroll period ends; the rest of the profile goes at once                            | Owner; PMK 168/2023 20(1)(c)                              | Decided, not built (#1447)                                              |
| Audit rows of a payroll reveal or export                     | 5 years                                                                                        | Owner                                                     | Decided, not built (#1447)                                              |
| Other audit rows                                             | 730 days                                                                                       | Existing                                                  | Built                                                                   |
| Attendance location verdicts                                 | 90 days (30 to 180); a person relied on it about pay: on hold                                  | Existing; owner for the hold                              | Built; the hold is manual                                               |
| Invoices, payments, stock and purchase records               | 10 years after the end of the FY                                                               | KUP 28(11), UU 8/1997 11(1)                               | Floor built for stock and purchase (#1447); no invoice module, no purge |
| Customer, order and complaint data of an e-commerce operator | At least 5 years from when the data was obtained                                               | PP 80/2019 25(1)(b)                                       | Open for `booking` (1,095 days)                                         |
| Leads, visitor data, forms                                   | Unchanged short periods                                                                        | UU PDP 43(1)(a)                                           | Built                                                                   |
| A tenant's own row                                           | 10 years after the end of the FY in which the service ended                                    | Owner                                                     | End recorded; names not replaced (#1698)                                |
| Government archives                                          | The agency's own retention schedule (JRA)                                                      | UU 43/2009 48 and 51                                      | Needs the agency                                                        |
| Electronic medical records                                   | 25 years after the last visit                                                                  | Permenkes 24/2022 39(1)                                   | Out of scope of the file drive                                          |
| Gate and incident records                                    | 24 months                                                                                      | ADR-0197                                                  | In force                                                                |
| File of a personal-data breach                               | 5 years                                                                                        | Project advice                                            | In force from this ADR                                                  |
| Backups                                                      | 14 days by default; erasures are replayed after a restore                                      | Owner                                                     | Replay not built (#2404)                                                |

Ten years from the end of a financial year can be 4,018 days after a row was
written. The present maximum of 3,650 days in `hr_workforce`, `inventory` and
`procurement` is shorter than the law asks.

### 4. What changes in earlier ADRs

| ADR  | Change                                                                                                                                                                                                      |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0128 | The retention of purchase documents has a legal minimum of 10 years; decided, not built                                                                                                                     |
| 0132 | Payroll code no longer waits for a counsel review; the go-live gate and the controller's signature stay                                                                                                     |
| 0136 | The legal half of Amendment A1 is answered: deduction allowed, at most 50 percent of each payment. A1 stays Proposed until the maintainer accepts                                                           |
| 0138 | Location is not "specific" data; the basis is a legitimate interest with a recorded balancing test; 90 days stays. A granted erasure request deletes the verdicts, so enabling is no longer blocked (#2402) |
| 0142 | A person may receive their own commission; the reason of a correction is released after a check for other people                                                                                            |
| 0148 | Provider agreements and the StarSender text need the owner; a review by counsel is optional                                                                                                                 |
| 0153 | O5 is decided: tenant = controller; an import states its basis, `not_stated` is refused there                                                                                                               |
| 0158 | Q4 needs the owner only; one line about personal data is added to the text                                                                                                                                  |
| 0188 | People who can be reached get a notice before and after the erasure; decided, not built                                                                                                                     |
| 0189 | The notice duty is confirmed, before and after; #2378 uses a window of 7 days                                                                                                                               |
| 0197 | Statutory deadlines and periods are no longer "needs legal counsel": they are answered in the reference document                                                                                            |

## Sources

All read on 27 December 2026. Links, states and articles are in
[section 2 of the reference document](../awcms/legal-basis-and-retention.md#2-sources).

- **From official sites:** UU 27/2022, UU 27/2026, UU 28/2026, UU 28/2007 (KUP Pasal
  28), UU 8/1997, UU 43/2009, UU 18/2003, UU 24/2011, PP 36/2021, PP 35/2021,
  PP 71/2019, PP 80/2019, PP 44/2015, PMK 168/2023, Permenkominfo 5/2020 and
  20/2016, Permenkomdigi 5/2025, Permenkes 24/2022, and Constitutional Court decision
  151/PUU-XXII/2024.
- **From a copy:** PP 33/2026. A scan on a third-party site, without elucidation, in
  force from 16 January 2027. No official copy was found.
- **Not read:** UU ITE, UU 8/1999, UU 17/2023, PP 28/2012, PMK 81/2024, PER-11/PJ/2025,
  Permenkominfo 10/2021, the rules on tax consultants and the payment rules of Bank
  Indonesia. Nothing is claimed about them.
- **Conflicts between rules** and how they are read:
  [section 3](../awcms/legal-basis-and-retention.md#3-conflicts-between-rules).

## Consequences

- **Positive:** the issues above have an answer or a named person. Payroll can be built
  and tested with invented data.
- **Negative:** the reading can be wrong. A controller that relies on it bears that
  risk, and every document says so once near its top.
- **Negative:** after the purge an employer has no records against an old wage claim,
  because UU 27/2026 Pasal 152 sets no time limit for such a claim.
- **Negative:** the go-live gate still asks for a counsel review date and does not check
  the adoption of the DPIA. Until the code changes, the gate is stricter on the first
  point and weaker on the second than this decision.
- **Amendment note (27 December 2026, #1449):** the two differences in the point above
  are built. The gate now requires the recorded adoption of the current DPIA version
  and treats the counsel review as optional. The point above describes the state when
  this ADR was written.
- **Rollback:** revert the documents. No data and no code depend on this ADR yet.

## Rejected alternatives

- **Keep waiting for a lawyer.** No one was appointed, and no text that was read asks for
  it.
- **Keep payroll records without an end date.** Safe against late claims, but UU PDP
  Pasal 42 to 44 ask for an end.
- **Purge payroll rows 10 years after their own financial year.** Allowed by tax law, but
  it would remove the records of people who still work there.
- **Remove the counsel row and the gate key now.** That is a code change with tests and
  belongs in its own pull request.

## Amendment 2026-12-27, second — choices made after this ADR

- **Decision maker:** the owner, in the choice dialog of 2026-12-27, about 13:30 WIB.
- The project's own reading of the law, not legal advice:
  [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md).

- **ADR-0136 Amendment A1 is accepted.** The row for 0136 in section 4 and the words
  "stays Proposed" there describe the time before this note.
- **Billing profile:** kept until 5 years after the relationship ends. Decided, not built.
- **Attendance location verdicts and unconfirmed newsletter addresses:** named with their
  exact period in the privacy notice only; no notice is sent. The text has no exception
  for them, so that risk stays. Decided, not built (#2405).
