🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0207-a-restore-ends-every-session-link-and-one-time-code.id.md)

# ADR-0207 — A restore ends every session, link and one-time code

- **Status:** Proposed
- **Date:** 2026-12-30
- **Decision maker:** not yet accepted. The choice follows the plan on issue #2437 (short-lived rows need no list).
- **Related:** Issue #2437; [ADR-0204](0204-outbound-messages-of-a-restored-database-are-held-by-a-database-setting.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A restored database holds sessions, reset links, invitations and one-time codes
as they were when the backup was made. Those that were ended or used since then
are usable again, and nothing in the restored database says which they are.

## Decision

1. All of them are ended, in every tenant: sessions, password reset tokens,
   pending invitations, session handoff codes, MFA challenges and Telegram link
   codes. Only rows that are still usable are changed, so a second run changes
   nothing.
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
  (the owner decided that such an account sets it up again; not built yet).
- Not ended: machine credentials, BFF client secrets, engagement source tokens,
  delegated access grants, roles, scopes, deactivations, channel connections and
  theme preview links. Stop requests are not repeated either. The restore drill
  runbook reviews these by hand.
- Tenant selection tokens live at most 120 seconds and passkey challenges at most
  15 minutes; neither is changed.
