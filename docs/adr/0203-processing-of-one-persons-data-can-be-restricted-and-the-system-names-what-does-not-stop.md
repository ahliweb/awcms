🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.id.md)

# ADR-0203 — Processing of one person's data can be restricted, and the system names what does not stop

- **Status:** Accepted (2026-12-30)
- **Date:** 2026-12-27
- **Decision maker:** the owner decided three points on 27 December 2026 (section 7). More points followed on 30 December 2026 (sections 5a and 7). The owner accepted the ADR as a whole on 30 December 2026.
- **Related:** Issues #2403, #960, #2404 and #2437; [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md), [ADR-0138](0138-geolocation-attendance-evidence-verdict-only-off-by-default.md), [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md); [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md) P14.

**Built so far:** the table, the steps, the API, the location verdict and its purge
(slice 2 of #2403), and the automatic erasure of accounts and profiles (#2463, step 1,
`sql/1250`), the purge of Telegram, push, WhatsApp and email rows (#2463, step 2;
`sql/1280`), form drafts, invitations and registration requests (#2463,
step 4; `sql/1290` and `sql/1300`), subscriptions, erasure notices, commission requests and
leads (#2463, step 5; `sql/1310` and `sql/1311`), data-subject request records
(#2463; `sql/1320`), the three archived histories (#1397, section 7 point 12), commission (#2462, section 5a, `sql/1260`), and the screen with the marks on the
user list and the workforce list (slice 3 of #2403; reading the requests is recorded as a
sensitive read). The repeat after a restore is
[ADR-0210](0210-a-restore-repeats-opt-outs-and-processing-restrictions.md) (#2437).
**Not built:** payroll (section 5). The purges that stay without the question are out of scope (section 7
point 9). None of these is a safeguard until it is
built.

## Context

A person can ask a controller to postpone or restrict the processing of their data.
The system can export and erase the data of one person, but it has no mark that says
"restricted", and no module could ask for it. The DPIA of phase 3 records this as R-16.

What the law asks, in the project's own reading (P14, not legal advice):

- The controller acts within 72 hours of the request, for all or part of the processing.
- It may refuse only on three grounds, with the reason and the consequences.
- While a restriction lasts it may only **store** the data.
- Restricted data must be clearly recognizable in the system.
- The person is told that it was done.

The main risk is a mark that nobody asks for: it would look like protection.

## Decision

### 1. The mark belongs to a person

The key is the profile (`profile_id`) in one tenant. Every employment and every account
has one. An employment as the key would miss messages and accounts; an account as the
key would miss employees without a login.

A new table `awcms_processing_restrictions`, owned by `data_lifecycle`, holds one row
per request:

- **Steps:** `requested`, then `applied`, `refused` or `closed` (withdrawn by the
  person, or identity not verified); `applied`, then `lifted`. Every step stores who
  and when. The row also stores when the person was told.
- **Part of the processing:** the row names the processing that goes on, each with one
  of the three legal grounds, or with `not_requested` when the person did not ask to stop
  it. When it names none, everything is restricted. The purge by age cannot be named.
- **History:** at most one open row per person. A new request is a new row. The
  application role cannot delete a row, a trigger allows only the steps above, and no
  purge removes rows.
- A profile with an open row cannot be merged into another one.

### 2. What asks, and what does not

| Processing                                   | Module                                   | First version                                       |
| -------------------------------------------- | ---------------------------------------- | --------------------------------------------------- |
| Location verdict at a clock-in               | `hr_workforce`                           | **Asks**, before the position is evaluated          |
| Payroll run                                  | `hr_payroll`                             | Contract in section 5; built with #960              |
| Pay proposals and approvals                  | `hr_payroll`                             | Does not ask                                        |
| Commission: post, approve, release, pay      | `hr_commission`                          | **Asks**, and the step waits (section 5a)           |
| Attendance, corrections, shifts, employment  | `hr_workforce`                           | Does not ask: the attendance record is kept         |
| Work figures; staff planned on bookings      | `hr_workforce`, `booking`                | Does not ask                                        |
| Email, push, Telegram and WhatsApp messages  | the delivery modules                     | Does not ask; security mail always goes             |
| Workflow tasks, visits of a signed-in person | `workflow`, `visitor_analytics`          | Does not ask                                        |
| Reports, comments, media                     | `reporting`, `comments`, `media_library` | Does not ask                                        |
| Purge of location verdicts                   | `hr_workforce`                           | **Asks**: a restricted person is skipped            |
| Automatic erasure of accounts and profiles   | `data_lifecycle`                         | **Asks**, in the database (section 6)               |
| Purge of Telegram, push and WhatsApp rows    | the delivery modules                     | **Asks**: a restricted person is skipped            |
| Purge of email messages and attempts         | `email`                                  | **Asks**, matched by address (section 7)            |
| Purge of visits and aged comments            | `visitor_analytics`, `comments`          | **Asks** where the row names an account (section 6) |
| Purge of drafts, invitations and sign-ups    | `form_drafts`, `identity_access`         | **Asks**, by account or address (sections 6, 7)     |
| Purge of subscriptions, erasure notices      | `newsletter`, `data_lifecycle`           | **Asks**, by address or account (section 6)         |
| Purge of commission requests                 | `hr_commission`                          | **Asks**, by employment (section 6)                 |
| Purge of leads and follow-up tasks           | `crm_leads`, `crm_follow_up`             | **Asks** where the lead is linked (section 6)       |
| Purge of data-subject request records        | `data_lifecycle`                         | **Asks**, by account (section 6)                    |
| Archive and purge of the three histories     | `identity_access` and two others         | **Asks**, by every account (section 7 point 12)     |
| Other retention purges                       | every module                             | Do not ask: out of scope (section 7 point 9)        |
| Login, sessions, audit                       | `identity_access`, `logging`             | Never ask: security                                 |

Also not covered: colleagues can still open and export the data; backups; data already
with a provider; WhatsApp to a bare number, which names no person.

The table is a list in code. The API returns it with a restriction, and the screen shows
"Stops by itself" and "Stop this by hand". A test fails when the list says "asks" and the
module does not call the port.

### 3. How a module asks

A port in `_shared/ports` takes profile ids and the kind of processing and returns the
restricted ones. A module that writes holds a shared lock on the person until its
transaction ends, and applying a restriction takes the exclusive one, so work under way
ends first. When the question fails, a location verdict is not made, the clock-in is still
recorded, and a purge deletes nothing.

The purge already waits from the **request**, not only from the decision: what is deleted
in those 72 hours cannot be brought back. So recording a request, like applying one, takes the
tenant's retention lock: a purge under way ends first, and when that takes too long nothing
changes and the caller retries.

### 4. Who decides, and the clock

- Four permissions of `data_lifecycle.processing_restriction`: `read`, `create`
  (record a request), `approve` (apply, refuse or close) and `release` (lift). There
  is no maker and checker: applying is urgent and can be undone.
- **One's own request:** anybody with the permission may apply a restriction to
  themselves. Refusing, closing or lifting one's own is refused with a clear message,
  unless no other active account of the tenant holds that permission. The audit row
  marks such a decision.
- Machine credentials cannot take any of these steps. Support sessions may record a
  request, and can neither decide, lift, nor record that the person was told.
- A refusal needs a reason and one of the three legal grounds. A lift says whether the
  person ended the restriction or its ground ended.
- **Clock:** 72 hours from the receipt of the request to decide, then 72 hours to tell
  the person. The law lets a refusal count from verification; one stricter clock is
  simpler. When the time is over, the request is shown first as overdue, and it stays
  marked as late. The system never decides by itself and never ends a restriction.
- Every change needs an `Idempotency-Key` and writes an audit row without free text.
- A mark "Processing restricted" also shows on the pages of the employee and the user.

### 5. Contract for payroll (#960)

1. Calculate, finalize and pay each ask again.
2. A person whose payroll is restricted appears in the run as the finding
   `PROCESSING_RESTRICTED`, without an amount.
3. An approver decides for that run, with a reason and a legal ground: include the
   person, or leave them out (section 7). This never lifts the restriction.
4. A run with an undecided finding cannot be finalized. A person who is left out stays
   listed as wages still open. Wages never disappear silently.
5. When the restriction names payroll as processing that goes on, there is no finding.

### 5a. Commission (#2462)

- Post (also the intake job), approve, release and pay ask inside the writing transaction. A
  void does not ask: it takes a commission back and moves nothing forward.
- A step of a restricted person waits, shown with the reason "processing restricted". The
  request answers `409`; a queued request stays `pending` and marked as waiting.
- A holder of `hr_commission.accruals.approve` decides the waiting step, with a reason and one
  of the three legal grounds: let it go on, or leave it until the restriction ends. The
  decision counts for that step of that item under that restriction only. It never lifts the
  restriction. Nobody decides a step of their own commission.
- When the restriction ends, the step goes on without a new intake.
- When the question fails, the step does not go on (`503`, or the queued request is looked at
  again).
- Payroll cannot be switched on while the coverage list says that commission does not ask.
- The approver screen is `/admin/hr/commission-holds` (#2494). It uses the same permissions and
  office rule as the two API routes, and warns about waiting requests that no published rule
  covers any more and about an intake queue close to its cap. Retiring a rule answers with the
  number of such requests.
- Decided by the owner (choice dialog, 30 December 2026):
  - Who decides stays as above: a holder of `hr_commission.accruals.approve`, and only the
    person the commission belongs to is barred. The person who asked for a step may decide it
    and then take it, payment included.
  - The free text of the reason is withheld from the subject export. The export keeps the
    decision and the legal ground, and names the column as withheld.

### 6. Next to the other mechanisms

- **Erasure the person asked for:** a restriction does not block it, because the person
  asked for both. The row stays.
- **Automatic erasure (ADR-0184, ADR-0188):** nobody asked for it, so it is deletion by
  age and section 7 point 1 applies. From the request until it is refused, closed or lifted
  (#2463, step 1, `sql/1250`):
  - The holder of an account is not told about an erasure, no proposal is opened, and a
    proposal that already waits cannot be approved (`409 SUBJECT_NOT_DUE`). It stays
    pending. The database also refuses to complete it.
  - A deleted profile without an account, and its identifiers, are neither told about nor
    overwritten. Two RESTRICTIVE floors hold the role that erases to this.
  - A restricted person takes no place in a batch, so the others still go.
  - The question is part of the statement that lists or writes. When it cannot be answered,
    the statement fails, that tenant loses nothing and the run reports it.
  - Every pass that tells, proposes or erases takes the shared form of the retention lock of
    the tenant before it reads, so recording a request (section 3) waits for it.
- **Visits and comments (#2463, step 3):** a row is tied to a person only through the account
  it names. No row is matched by an address, a cookie or a network hash.
  - `analytics:purge` and `POST /api/v1/analytics/retention/purge` keep the visit events and
    sessions of a restricted account: nothing of them is deleted, cleared or anonymized. A
    session and its events count together, whichever of the two names the account.
  - `comments:retention` keeps the author fields of the aged comments of a restricted
    registered author.
  - The question is part of each statement, before its `LIMIT`. When it cannot be answered,
    the visit pass of that tenant deletes and changes nothing, and no comment is anonymized.
    The abuse-report passes of `comments:retention` run first, in their own transactions,
    and stay done.
  - A row the erasure the person asked for has already marked `[erased]` is not held: the
    session, the event or the comment follows the normal age passes.
  - There is no database floor for these tables: the condition is in the job's statements
    only.
  - Not covered: anonymous visits and comments, the daily visit totals, reply subscriptions
    (they hold a keyed hash and an encrypted address), abuse reports and abuse telemetry.
    The public visit beacon records no account today, so the visits it collects are tied to
    nobody and are purged by age.
- **Form drafts, invitations and registration requests (#2463, step 4):** a row is tied to a
  person through the account it names: the account that created a draft, the account that
  accepted an invitation, the account created from a registration request. The account that
  only reviewed or sent one is not a tie. An invitation or a request without an account is
  tied by its address (section 7 point 7).
  - `form-drafts:purge` keeps the old drafts of a restricted account. They are still marked
    `expired` when due, which deletes nothing.
  - `data-lifecycle:archive-purge` keeps the accepted invitation and the approved
    registration request of a restricted account, and the invitations and requests without
    an account that are matched by address.
  - The question is part of each statement, before its `LIMIT`. When it cannot be answered,
    nothing is deleted.
  - An invitation or a request of an account whose erasure has completed is not held. The
    request ledger answers this, not the erased columns.
  - There is no database floor for these tables: the condition is in the job's statements
    only.
- **Records, commission requests and leads (#2463, step 5):** each deletion asks by the tie the
  row already has.
  - Newsletter subscribers (unconfirmed, or unsubscribed for a year): by address, as in
    section 7 point 6.
  - Erasure notices: by the profile or the account they name. A completed erasure of that
    account lets the row go.
  - Data-subject request records (`sql/1320`): by the account they are about (section 7
    point 8). A record of an account whose erasure has completed is not held.
  - Settled commission intake requests: by the profile of the employment.
  - Lead retention (`sql/1311`: the sweep and the notice before it) and closed follow-up tasks:
    by the profile the lead is linked to (ADR-0188). A merge keeps the link on the lead it was
    made for, so:
    - follow-up tasks are held in both directions, one step each way;
    - the sweep and the notice hold a lead that was merged into a linked one, and the
      surviving lead when only the absorbed one is linked (`sql/1321`, section 7 point 11).
  - A held lead gets no notice. Once the restriction is refused, closed or lifted, an overdue
    lead can be erased by the next sweep before any notice goes out. Removing the link of a
    lead releases the hold too.
  - Each question is part of the statement that picks the rows, before its `LIMIT`. When it
    cannot be answered, nothing is deleted. There is no database floor for these.
  - Out of scope: a lead without a link and every other row that is not tied to a person
    without a new identity rule (section 7 point 9), and records of authority and of who acted
    (point 10; the three archived histories of point 12 are the exception).
- **External identity links of a removed SSO provider (#1397, `sql/1620`):** deleted 180
  days after the removal of the provider. This is deletion by age, so section 7 point 1
  applies: the link of a restricted person stays, found through its identity and profile,
  and so does the provider. The others still go. A link whose identity cannot be found
  stays. The condition is inside the purge function, before its `LIMIT`, and the dry run
  counts those rows as held. Apart from restrictions, any active legal hold on identity
  data keeps the links too (owner decision of 2 January 2027, `sql/1630`).
- **Export:** goes on, and contains the restriction with its reason.
- **Legal hold:** keeps rows; a restriction stops their use. Both can apply.
- **Restore:** a restriction made after the backup is lost and processing would resume
  silently. It has to be repeated like an erasure. The list of ADR-0202 names accounts
  and erasures only, so this becomes part of #2437. Until then nothing outside the
  database names the lost restrictions, and the erasure by age takes such a person again.

### 7. Decided by the owner

The owner chose these three answers on 27 December 2026, about 23:00 WIB, in a choice
dialogue. They are recorded on #2403.

1. **Deletion by age also stops for a restricted person, step by step.** Location verdicts
   come first, the other kinds of data in #2463.
   - Why: "only store" speaks for it, and a person may ask because they need the evidence.
     Without it, only a legal hold keeps the evidence, and a hold covers a whole table, not
     one person.
   - Data then stays longer than its normal period. The privacy notice has to say so.
   - When the restriction ends, the next purge removes what is past its period.
2. **Wages of a restricted person may be calculated by a recorded decision in each run**, as
   in section 5, with a reason and a legal ground. Otherwise the person would wait until the
   restriction ends, and wages could be late.
3. **Commission follows the same rule (#2462) before payroll can be switched
   on.** Built as section 5a describes.

The owner also chose these two answers on 30 December 2026, in a choice dialogue, for the
screen of slice 3.

4. **The mark "Processing restricted" is visible to every reader of the list** (the user list
   and the workforce list). It says yes or no only: the note and the reason stay behind the
   `read` permission of section 4.
5. **The note and the reason of a restriction stay in the subject export** (section 6). This
   differs from the free-text reason of a commission decision (section 5a), which is withheld.

The owner chose one more answer on 30 December 2026, in a choice dialogue, for email
(#2463):

6. **Email is matched by address when the purge runs.** An email row names an address and no
   person. `email:queue:purge` keeps a finished message, and its delivery attempts, when
   `to_address` equals a login identifier or an email identifier of a person whose
   restriction is `requested` or `applied`. Both sides are compared trimmed and in lower
   case. An identifier that was removed (soft deleted) still counts. The question is part of
   each `DELETE`; when it cannot be answered, the pass of that tenant deletes nothing.
   - Limit: mail sent to an address the person no longer has, such as a login address that
     was changed since, is not found and is purged by age.
   - Limit: mail to a shared address is kept longer, whoever else it was for.
   - Not covered: provider events and test-send recipients are still purged by age. Who
     needs that evidence places a legal hold.
   - The worker role gets four columns of the profile identifiers, and a RESTRICTIVE policy
     shows it email rows only (`sql/1280`).

The owner chose one more answer on 30 December 2026, in a choice dialogue, for invitations
and registration requests without an account (#2463):

7. **They are matched by address too.** An invitation nobody accepted (pending, expired or
   revoked) and a registration request without an account (pending or rejected) stay when
   `login_identifier` equals a login identifier or an email identifier of a person whose
   restriction is `requested` or `applied`. The comparison, the soft-deleted identifiers and
   `[erased]` are as in point 6. The condition is part of the `DELETE`, before its `LIMIT`,
   and of the dry-run count; when it cannot be answered, nothing is deleted.
   - Limit: a row for an address the person no longer has is not found and is purged by age.
   - Limit: a row for a shared address is kept longer, whoever else uses it.
   - Rows of an account are not matched by address: the account on the row decides, and a
     completed erasure still lets them go.
   - The worker role gets one more column, the invited address (`sql/1300`).

The owner chose two more answers on 30 December 2026, in choice dialogues, to finish #2463:

8. **Data-subject request records wait too.** The table is archived in order of age, so one
   held record would have held back every younger one, of everybody. The archive now marks
   each row it has written (`archived_at`, `sql/1320`) instead of remembering one point in
   time:
   - the archive pass takes the rows that may go and have no mark, and the purge deletes
     marked rows only, so a row that was never archived is never purged;
   - a held record, or one that still waits for a decision, is skipped by itself and is
     archived by the first run after it may go;
   - the mark is set by primary key in the transaction that records the manifest. A failure
     before it means the row is written to the archive again, not lost;
   - the question is part of the statement that picks, marks and counts; when it cannot be
     answered, nothing is archived or deleted;
   - a database floor keeps `awcms_worker` from deleting a record without the mark or one
     that still waits for a decision. The guard of retention proposals now fires only for
     the columns it judges, so the mark does not reach it;
   - an account keeps its records for the person they are about, not for the person who
     asked or decided. A record archived before this change is written once more.
9. **Rows that are not tied to a person without a new identity rule are out of scope.** This
   covers rows that hold only a phone number, or a hash or encrypted copy of a number or an
   address (WhatsApp messages without a profile, service windows, webhook receipts, media
   requests, reply subscriptions, abuse reports and telemetry, website form submissions),
   email provider events and test-send recipients, anonymous visits and comments and the
   daily visit totals, contacts and conversations of a chat channel without a profile, leads
   and tasks without a link, mail and addresses a person no longer has, and technical logs
   and queues. They are deleted by age as before. **Workaround:** a legal hold keeps such
   rows. It covers a whole table, not one person, and has to be released by hand.
10. **Delegated access grants, workflow instances and their history are out of scope for
    another reason.** They name accounts, so they can be tied to a person, but they are
    records of authority and of who acted, not data about that person. They are deleted by
    age as before. **Workaround:** a legal hold on the lifecycle descriptor of the table
    keeps them. A table without a lifecycle descriptor needs a tenant-wide legal hold.
11. **The surviving lead of a merge waits too.** The sweep and its notice read the merge
    records: while a merge is not reverted, a linked restricted person on the absorbed lead
    also holds the survivor (`sql/1321`). A reverted merge holds nothing. Two leads absorbed
    into one survivor do not hold each other: a link on one of them holds that lead and the
    survivor, not the other. The decisions of 30 December 2026 are recorded on
    [#2463](https://github.com/ahliweb/awcms/issues/2463#issuecomment-8214125660).

The owner chose one more answer on 2 January 2027, in a choice dialogue, for
[#1397](https://github.com/ahliweb/awcms/issues/1397):

12. **A restriction also holds the three archived histories:** business scope assignment
    events, tenant status transitions and event replays. Every account a row names holds it,
    the one who only acted included. Their archive files stay with no time limit for now.

    Two further answers of the owner on 2 January 2027, in a choice dialogue:
    - **The actor columns hold too** (`actor_tenant_user_id`, `requested_by`), together with
      the holder of the assignment behind an event. This differs from point 10, for these
      three tables only. Without it two of the tables, which name nobody else, would never be
      held.
    - **Accepted:** through the dry run a tenant admin may be able to identify that a named
      platform operator has an open restriction request. No note and no reason is shown.

    How point 12 is built:
    - The subject-data registry already classifies the actor columns as the person's own
      (`subject`).
    - A held row is neither copied to the archive nor deleted, and the dry run counts it as
      held. The condition is part of each statement, before its `LIMIT`. When it cannot be
      answered, nothing of that table is archived or deleted. There is no database floor for
      this condition.
    - A request recorded while an archive pass is running may still find the row copied to the
      archive. The row is not deleted.
    - The operator of a tenant status change belongs to the platform tenant, and the
      restriction is recorded there. The job reads it under that tenant's context and
      retention lock, for the accounts the rows name only.
    - An account that cannot be found keeps its row. An account whose erasure has completed
      does not.

## Consequences

- **Positive:** a request can be answered in time and the answer can be proved. Every
  gap is named where the decision is made.
- **Negative:** in the first version most processing still has to be stopped by hand.
- **Negative:** data of a restricted person is kept longer than its normal period.
- **Negative:** a person who was told about an erasure and then asked to restrict gets no
  second notice. A profile goes with the first run after the restriction ends, later than
  the date in the mail; an account still waits for an approval.
- **Negative:** a restriction has no end date and can be forgotten. The screen shows its
  age.
- **Negative:** one more query at a clock-in, only where location evidence is on.
- **Negative (commission):** a queued request that waits for months is judged by the rules as
  they are when it is posted. A rule retired without a successor, or an employment removed,
  during the restriction ends it as `refused`. It is listed with the exceptions and purged
  with its base amount after the normal retention of refused rows (90 days by default).
- **Negative (commission):** a waiting request counts towards the cap of 10,000 live rows per
  tenant. A restriction of a person with much volume can make the intake of the whole tenant
  answer `full`; the alarm on the age of the queue leaves waiting rows out, and the number
  that waits is shown by the API only.
- **Rollback:** revert the change. The table stays as a record.

## Rejected alternatives

- **More request types in `awcms_subject_requests`:** it names an account, so an employee
  without a login cannot have a request, and it has no step for a lift.
- **A yes or no column on the profile:** no history, no reason, no clock.
- **Applying automatically after 72 hours:** the controller has to weigh the request, and
  a restriction can stop wages.
- **Building every module that has to ask at once:** the first use would come much later.
  The list keeps the difference visible.
