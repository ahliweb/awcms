🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0210-a-restore-repeats-opt-outs-and-processing-restrictions.id.md)

# ADR-0210 — A restore repeats opt-outs and processing restrictions

- **Status:** Accepted
- **Date:** 2027-01-02
- **Decision maker:** the repository owner, 2027-01-02, by a choice dialog in the orchestrator session: the replay stays strictness-only (a lift is not repeated), and this ADR is accepted, including that a repeated restriction covers all processing. The choice follows the plan on issue #2437 and [ADR-0203](0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md) section 6 (a restriction has to be repeated like an erasure).
- **Related:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md), [ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A restored database has forgotten who asked to stop after the backup was made.
Mail and messages go out again, and processing that was restricted resumes.

## Decision

1. Six kinds of stop are recorded in `awcms_executed_erasures` (`sql/1580`, what is in
   force backfilled by `sql/1581`), by the database, in the stopping transaction:
   a newsletter subscriber unsubscribed, suppressed or removed (deleted, or
   emptied when suppressed), a WhatsApp marketing consent withdrawn, and a processing
   restriction requested or applied. An entry names the row, or the profile for a
   restriction. It holds no address, number, note or reason. A stop can be taken
   back and made again, so its time is part of the entry. The backfill reads
   deleted subscribers from the audit log and lists nothing older than the 400
   days the ledger keeps.
2. `erasures:replay` repeats them with the same `--actor`, dry run and `--apply`.
   It only stops: a resubscribe, a new consent and a lifted, refused or closed
   restriction are not listed. A stop that was taken back before the list was
   written is repeated all the same, and a person takes it back again.
3. A repeated restriction goes through the same steps as the first time and covers
   all processing: the list does not carry what the person let go on. Where the
   restored database holds an older restriction that lets something go on, or the
   profile was merged, the replay changes nothing and counts `manual`.
4. A removed subscriber is an erasure, so the replay removes it again through
   the same removal as the first time. A legal hold in the restored database wins
   (`held`, left open); a `pending` or `active` row is
   unsubscribed all the same (`held_withdrawn`), because a hold forbids deletion,
   not stopping mail. A suppressed address needs `EMAIL_RECIPIENT_HASH_KEYS`,
   without it the entry is counted `manual`. The purge by age deletes rows too
   and is recorded the same way: a replay removes such a row again, also where the
   restored copy is not yet old enough to be purged.
5. A repeated unsubscribe or suppression keeps the time of the first one, so the
   retention of the row does not start again.
6. A row or profile the restored database does not have counts as `missing`: it
   was added after the backup, so there is nothing to mail or process there.
7. Suppression lists (the second part of #2437; accepted by the repository owner
   on 2027-01-02, by a choice dialog in the orchestrator session, with keyed
   e-mail hashes only). An address or number put on the e-mail or WhatsApp
   suppression list is recorded by `sql/1700` (what is listed now, by
   `sql/1701`) and put back by the replay. The row is gone after a restore, so
   this is the exception to section 1: the entry carries the row id, the time and
   the keyed hash of the recipient, as ADR-0202 does for an erased WhatsApp
   number. An e-mail row from before Issue #1663 has an unkeyed SHA-256, which
   can be guessed from a list of addresses: it is not recorded, and is reviewed
   by hand (restore drill, section 5, step 8). There is still no address, number,
   masked form or reason. The kind says how far the suppression reaches (all
   messages, or all but security messages), so a replay does not block the
   "forgot password" of section 5 of the restore drill where the entry did not. A
   replayed row shows the masked form `repeated after a restore` and the reason
   of its strength, not the original one. The replay adds or widens a row and
   removes none. Without the key of a hash in the ring the entry is counted
   `manual`.
8. Telegram stops (the third part of #2437; accepted by the repository owner on
   2027-01-02, by a choice dialog in the orchestrator session). A withdrawn purpose of a customer
   contact and an ended staff chat binding are recorded by `sql/1900` (what is
   stopped now, by `sql/1901`). This stays within section 1: the entry names the
   contact or the binding, which is all the replay needs, and holds no chat id,
   user id or hash. A contact or binding that is not in the restored database has
   nothing to be sent to (section 6). The purpose is part of the kind, so a replay
   stops no more than was stopped. The replay appends an `opt_out` to the consent
   ledger and cancels the waiting messages of that purpose, or ends the binding
   through the one revocation path. A replayed binding shows the cause `admin`,
   not the original one. The consent evidence it appends records the method
   `operator_withdrawal` and the operator who ran the replay, not how the person
   stopped. A replayed `support` withdrawal also sets a `started` contact to
   `stopped`; otherwise the contact keeps its restored state, and every send
   reads the consent ledger. A new link or opt-in is never listed.
9. An ended comment reply subscription (Issue #2592; accepted by the repository owner on 2027-01-02) is recorded by `sql/2100`
   as `comment_reply_unsubscribed`, as every new stop
   is. The entry names the subscription row only, no address and no hash of
   one. The replay ends the row again and removes its address; a row that is not
   in the restored database has nothing to be sent to (section 6). A
   confirmation is not listed: a restore can lose it, never bring it back.

## Alternatives

- Hold all marketing and all processing until somebody reviews it: needs no list,
  but the review has nothing to go by, because the restored database does not
  know who stopped.
- Carry the processing that goes on, and repeat a lift too: closer to the last
  state, but the replay could then loosen a restriction, and the list format would
  change.

## Consequences

- When the ledger entry cannot be written, the stop fails, as an erasure does.
- The list shows stops up to its last export (hourly as shipped).
- A repeated restriction can be broader than the one that was lost. Where less
  is wanted, a person lifts it and records a new one. Its
  request note, reasons and receipt time are not the original ones. The 72 hours
  of a repeated request count from the time the entry was recorded.
- An older release refuses a list with the new kinds as a whole, so replay with
  the release that runs after the restore, on a migrated database.
- The keyed hash of a suppressed recipient stays in the ledger also after the
  entry was taken off the list: 400 days by default, up to 1095 where the tenant
  sets the retention of `data_lifecycle.executed_erasures` so, and longer under a
  legal hold. Exported lists are pruned with the backups, after 400 days at the
  latest; an off-site copy has to be expired there.
- An unkeyed e-mail suppression added after a backup is not repeated.
- Not repeated yet, still reviewed by hand (#2437): revoked Telegram bot
  endpoints, removed push subscriptions, and the CRM follow-up stops.
- A comment reply subscription confirmed after the backup is unconfirmed again
  after a restore, and has to be confirmed again.
