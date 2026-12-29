🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md)

# ADR-0202 — Executed erasures are kept in a ledger and listed beside the backups

- **Status:** Proposed
- **Date:** 2026-12-27
- **Decision maker:** not yet accepted; the choices below follow the plan on issue #2404.
- **Related:** Issue #2404; [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md), [ADR-0123](0123-backup-encryption-manifest-authentication.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A backup still holds what was erased after it was made. A restore brings it back,
and the restored database no longer says that it was erased.

## Decision

1. `awcms_executed_erasures` (`sql/1180`, backfilled by `sql/1181`) holds one
   row per erasure: tenant, kind, record id, scope, time, and for a data subject
   request the tenant user it was about. A request made after a backup does not
   exist in the restored database, so its id alone would name nobody. No name,
   contact, reason or decider.
2. Triggers on the state tables write it: an approved data subject erasure, an
   anonymized lead, a withdrawn form submission, an ended Telegram contact and a
   lead note a staff member erased by hand. A
   WhatsApp recipient erased by number has no record: the module writes the
   module's keyed HMAC of the number (owner decision of 27 December 2026, issue
   #2404). An erasure made before `sql/1180` has no hash and is counted as "to
   repeat by hand".
3. The entry is written in the erasing transaction. When it cannot be written,
   the erasure fails (a proposal of this ADR).
4. `deploy/backup/export-erasures.sh` writes the whole ledger beside the backups,
   encrypted and authenticated as a dump is, and copies it off-site. The shipped
   schedule is hourly (a proposal of this ADR). `restore-drill.sh` fails when the
   newest list is missing, stale or does not verify.
5. `restore-postgres.sh --target` exports the target's list before it overwrites
   it.
6. Entries are kept for 400 days (owner decision, as is the keyed hash of
   item 2). This holds only while **no backup is kept longer than the ledger**:
   an older backup can hold erasures that no list names any more. Local lists are
   pruned after 400 days even where backups are never pruned; the off-site
   destination has to expire lists after 400 days itself.
7. `bun run erasures:replay` repeats the list on a restored database before it
   serves anybody. It is a dry run unless `--apply` is given, prints counts and
   list line numbers only, and reads nothing from a list whose checksum,
   manifest or trailer does not verify, that is older than the backup, or that
   was read from another database than the backup. Every
   entry goes through the same eraser as the first time, one transaction each, so
   a legal hold in the restored database wins and is reported as `held`. A
   request made after the backup is executed by its subject, with an audit entry
   of its own; a request in the restored database that does not match its entry
   fails. A WhatsApp entry is repeated only when it is later than the backup, by
   its keyed hashes and the number on the messages they match; an earlier one is
   done when the restored ledger names it and stays open otherwise. An entry of
   an unknown tenant stays open. The command ends with a failure code while
   anything stays open. The scheduled export stays stopped until it has ended
   without a failure, or with open entries whose list and dump were copied out of
   retention.
8. The operator names one actor per tenant (`--actor`), who has to be an active
   user of that tenant; a tenant without one stays open. Rejected: one actor for
   all tenants (a person of one tenant would act in another); the original
   decider (not in the list, and may no longer exist after the restore).
9. The erasers run as `awcms_app`. Only the ledger entry, with its own id and
   `executed_at`, is written over the owner connection, after the erasure
   committed, with `ON CONFLICT DO NOTHING`; when that fails the command names
   the count and ends with a failure code. An entry that a trigger wrote during
   the replay keeps the time of the replay. The command also writes its result on
   the outbound hold of a restore over that connection
   ([ADR-0204](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.md)).
   Rejected: the whole replay as the
   owner (row-level security would no longer confine it); a new grant that lets
   the application write the ledger (the application could then forge entries).
10. A repeated form withdrawal is recorded with the reason `controller_decision`,
    and the audit entry says that it is a replay. Rejected: a new reason value (a
    migration and a contract change for the same fact); the first reason (not in
    the list).

## A rotated recipient hash key

A phone number is short enough to be found again from its hash by anybody who
holds the key. An entry carries a hash under every key of the ring, so the list
protects a number only as well as the weakest key in the ring.

The entry holds the hash of the number under **every** key that was in
`WHATSAPP_RECIPIENT_HASH_KEYS` at the erasure, each with its key id. A restored
row carries the hash it was written with, so it can be matched by equality, with
no key and no number, when that key was in the ring at the erasure. This covers a
rotation between the backup and the erasure, and between the erasure and the
restore, including the removal of an old key afterwards.

Not covered: a row written under a key that had already left the ring before the
erasure (the erasure itself did not match it), and a message row that holds a
number but no hash. A replay has to hash that row's number with the ring, and the
ring must then still hold a key listed in the entry. Changing the secret under an
unchanged key id breaks the match.

## Consequences

- A disaster loses the erasures made since the last list that reached the other
  host: about an hour with the shipped schedule.
- Opt-outs and revoked access are also brought back by a restore. They are not in
  the list; step 8 of the restore runbook reviews them by hand (#2437).
- A new kind of erasure needs its own trigger.
- A consent, suppression or reply window found only by its hash is now erased
  by the replay; no number is needed.
- A legal hold stops the erasure of a Telegram contact, not the withdrawal: the
  replay keeps the withdrawal of every purpose and the cancelled messages, and
  counts the entry as `held_withdrawn`, which stays open.
- Rows of an entry that was erased before `sql/1180` without a hash are still
  repeated by hand.
- Not listed: location evidence deleted by an operator with
  `awcms_hr_erase_location_evidence` (`sql/306`). Location verdicts deleted by
  a granted request are covered by the entry of that request (#2402).

## Alternatives considered

- **Query each source at export time:** no migration, but a new source is easy to
  forget and a number-based erasure cannot be seen.
- **Send each erasure out as it happens:** no gap, but the web application would
  hold the credentials of the backup destination.
