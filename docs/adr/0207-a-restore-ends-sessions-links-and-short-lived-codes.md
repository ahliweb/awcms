🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0207-a-restore-ends-sessions-links-and-short-lived-codes.id.md)

# ADR-0207 — A restore ends sessions, links and short-lived codes

- **Status:** Proposed
- **Date:** 2026-12-30
- **Decision maker:** not yet accepted. The choice follows the plan on issue #2437 (short-lived rows need no list).
- **Related:** Issue #2437; [ADR-0204](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A restored database holds sessions, reset links, invitations and one-time codes
as they were when the backup was made. Those that were ended or used since then
are usable again, and nothing in the restored database says which they are.

## Decision

1. These are ended, in every tenant, where still usable (lifetimes are the
   defaults), so a second run changes nothing:

   - sessions (120 minutes, at most 7 days);
   - password reset tokens (30 minutes);
   - pending invitations (168 hours);
   - session handoff codes (60 seconds);
   - MFA challenges (300 seconds);
   - Telegram link codes (10 minutes);
   - pending OMES enrollment challenges (15 minutes), marked `expired`.

2. `deploy/backup/end-restored-access.sql` does it, and
   `restore-postgres.sh --target` runs it after `pg_restore`. There is no option
   to skip it. It needs no application runtime, so it also serves a physical
   restore or a manual `pg_restore`, run by hand.
3. It runs as the database owner, one tenant at a time, because the tables are
   under `FORCE` row-level security. Each tenant with something ended gets one
   `restore.access_ended` audit event with counts and no actor.

## Alternatives

- A list beside the backups, replayed like the erasures: it keeps people signed
  in, but needs a new ledger kind and triggers, and loses what changed after the
  last list. Signing in again costs less than that.
- A step of `erasures:replay`: it would not run when the replay cannot run.
- A new session epoch read by every request: a migration, and a number that the
  restore itself rewinds.

## Consequences

- After a restore everybody signs in again, open invitations have to be issued
  again, and a password reset has to be asked for again.
- A password, MFA factor or passkey changed after the backup is still the old one
  after
  this step. The replay takes a changed password or MFA factor away
  ([ADR-0209](0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.md)).
- Not ended, although short-lived (a restore within the lifetime can use one
  again): tenant selection tokens (120 seconds), passkey challenges (at most 15
  minutes), single sign-on requests (10 minutes), channel OAuth states (10
  minutes), pending Telegram binding confirmations (10 minutes), public form
  challenges already solved (15 minutes), theme preview links (30 minutes, at
  most 120) and unused delegated access codes (24 hours).
- Not ended, with no expiry: MFA recovery codes. A code used after the backup
  works again. The restore drill runbook reviews the used ones and resets the
  MFA of those accounts.
- Not repeated by this step: changes to BFF client secrets, engagement source
  tokens, deactivations and channel connections, and stop requests. Revoked
  machine credentials, delegated access grants, role grants and business scopes
  are repeated by the replay ([ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.md)). The restore drill runbook reviews
  these by hand. A deleted row, such as a group membership, shows only in the
  audit events.
