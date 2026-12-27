🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.id.md)

# ADR-0202 — Executed erasures are kept in a ledger and listed beside the backups

- **Status:** Proposed
- **Date:** 2026-12-27
- **Decision maker:** not yet accepted; the choices below follow the plan on issue #2404.
- **Related:** Issue #2404; [ADR-0094](0094-subject-data-rights-and-per-module-personal-data-registry.md), [ADR-0123](0123-backup-encryption-manifest-authentication.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A backup still holds what was erased after it was made. A restore brings it back,
and the restored database no longer says that it was erased.

## Decision

1. `awcms_executed_erasures` (`sql/1180`) holds one row per erasure: tenant, kind,
   record id, scope and time. No name, contact, reason or actor.
2. Triggers on the state tables write it: an approved data subject erasure, an
   anonymized lead, a withdrawn form submission and an ended Telegram contact. A
   WhatsApp recipient erased by number has no record: the module writes the
   module's keyed HMAC of the number (owner decision of 27 December 2026, issue
   #2404). An erasure made before `sql/1180` has no hash and is counted as "to
   repeat by hand".
3. The entry is written in the erasing transaction. When it cannot be written,
   the erasure fails.
4. `deploy/backup/export-erasures.sh` writes the whole ledger hourly beside the
   backups, encrypted and authenticated as a dump is, and copies it off-site.
5. `restore-postgres.sh --target` exports the target's list before it overwrites
   it.
6. Entries are kept for 400 days.
7. Until the replay command exists, the operator erases the listed records again
   by hand before the restored database serves anybody.

## A rotated recipient hash key

The entry holds the hash of the number under **every** key that was in
`WHATSAPP_RECIPIENT_HASH_KEYS` at the erasure, each with its key id. A restored
row carries the hash it was written with, so it is found by equality, with no
key and no number, when that key was in the ring at the erasure. This covers a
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
  the list; a follow-up issue covers them together.
- A new kind of erasure needs its own trigger.

## Alternatives considered

- **Query each source at export time:** no migration, but a new source is easy to
  forget and a number-based erasure cannot be seen.
- **Send each erasure out as it happens:** no gap, but the web application would
  hold the credentials of the backup destination.
