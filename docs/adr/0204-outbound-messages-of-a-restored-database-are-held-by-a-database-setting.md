🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.id.md)

# ADR-0204 — Outbound messages of a restored database are held by a database setting

- **Status:** Proposed
- **Date:** 2026-12-28
- **Decision maker:** not yet accepted. The owner answered on 28 December 2026 that messages queued in the restored backup are cancelled; the mechanism follows the plan on issue #2437.
- **Related:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A restored database still holds messages that were queued when the backup was
made, and accounts and consent as they were then. A dispatch job that starts
against it sends them before the erasures are repeated.

## Facts measured

On PostgreSQL 18.7 and 17.12 (throwaway containers, 28 December 2026):

1. A database setting survives `pg_restore --clean --if-exists` into the same
   database, follows a rename, and a dump taken while it was set does not carry
   it into another database (restore without `--create`).
2. A session opened before the setting, so also a pooled server connection,
   does not see it with `current_setting`, and a session can override it there.
   `pg_db_role_setting` shows the new value at once and cannot be overridden.
3. A database owner that is not a superuser may not set it ("permission denied
   to set parameter") until a superuser runs
   `GRANT SET ON PARAMETER awcms.outbound_hold TO <owner>`. A role that does not
   own the database may not set it at all.

## Decision

1. The switch is the database setting `awcms.outbound_hold`, holding the UTC time
   the restore began. No table and no migration: a table is overwritten by the
   restore it has to guard.
2. `restore-postgres.sh --target` sets it before `pg_restore`. Where the role may
   not, it refuses before any change and prints the grant.
   `--without-outbound-hold` restores without it and says so; it is never the
   default. `security:readiness` warns beforehand.
3. Everything that sends reads it from the catalog inside its claim
   transaction: email, push, WhatsApp, Telegram (both modules), social publishing
   and both domain event dispatchers. While held, **all** domain event consumers
   pause, not only those that send. Scheduled publishing makes no social job for
   an article that was due before the start, booking reminders are recorded and
   not queued, and the OMES worker poll answers `idle`. The automatic profile
   erasure and its notice job (Issue #2405) tell and erase nobody, because the
   72 hours of a notice start when it is queued. For the same reason the notice
   job of the accounts tells nobody, and a retention proposal of an account
   cannot be approved (`409 OUTBOUND_HOLD_ACTIVE`): a notice that reads "queued"
   in the backup may never have left. A read that fails is an
   error (`outbound.hold.read_failed`) and, like a value that is not a time,
   holds everything. Every scheduled job is listed as held or not held with a
   reason, or a test fails.
4. The only message that leaves under the hold is a password reset e-mail queued
   after it began, and only once the replay has written its mark. The
   self-registration e-mail is queued in the same category, so it passes too.
   The exception opens once the mark exists, also when the replay left entries
   open.
5. `erasures:replay --apply` that completes writes its result on the hold, over
   its owner connection, as `<start>;open=<entries left open>`. A run that fails
   takes an earlier mark away. A start it cannot read, or an owner role that may
   not write the hold, is refused before anything is erased.
6. `bun run outbound:release` (database owner) refuses until that mark is there,
   and while it names open entries unless `--accept-open` is given. `--without-replay --reason=<text>`
   releases where the replay cannot be run, with a warning that erased people
   may be back. It refuses an unreadable start and a role that may not remove the
   setting before changing anything. It cancels what was queued before the hold
   began and the booking reminders already due, skips the pending deliveries of
   the OMES verdict consumer (an external worker would carry it out; every
   consumer is classified or a test fails), records an audit event per tenant,
   with the actor where `--actor` is given, and removes the setting last. A
   notice before an automatic erasure whose mail is cancelled loses its record,
   so the person is told again and the erasure waits its 72 hours again. A
   queued notice after in the backup is cancelled and not repeated.

## Alternatives

- `COMMENT ON DATABASE`: needs no grant, but puts a control in free text that an
  operator may overwrite.
- A table in a schema left out of the dump: needs a migration, and does not exist
  in an empty database before the restore.

## Consequences

- A deployment without a superuser needs the grant once, or restores without the
  hold and keeps the dispatch jobs stopped by hand. Without a hold the release
  does nothing, so what the backup had queued is sent when the jobs start.
- A physical restore (snapshot, point in time) or a manual `pg_restore` does not
  set the hold; the runbook sets it by hand.
- It is an operating safeguard, not a security boundary: the database owner can
  remove it.
- A record of a notice before reads as told, so keeping it would let the erasure
  go ahead for somebody whose mail was cancelled. The cancelled mail keeps its
  address until the e-mail queue purge removes it (`email.messages`, 90 days by
  default).
- After a restore the order is the replay, then the release, then the approval of
  the retention proposals of accounts (Issue #2405; restore drill runbook).
- Not reached: `crm-follow-up:dispatch`, `omnichannel-inbox:sla` and
  `channel-accounts:authorization-notice` (staff notices queued during the hold
  are sent after it), the OMES queue itself, a pending Telegram webhook change,
  and jobs that write to outside services without sending a message (DNS
  records, storage). The restore drill runbook, section 8, says what to check.
- The release keeps the pending deliveries of the other consumers. An approved
  attendance correction is applied, because it counts for pay, and its requester
  can get the outcome e-mail a second time.
- One small catalog read per claim.
