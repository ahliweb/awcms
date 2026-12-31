🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0208-a-restore-repeats-the-final-revocations-of-access.id.md)

# ADR-0208 — A restore repeats the final revocations of access

- **Status:** Proposed
- **Date:** 2026-12-30
- **Decision maker:** not yet accepted. The choice follows the plan on issue #2437 (access that was taken away goes into the ledger of ADR-0202 as new kinds).
- **Related:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md), [ADR-0207](0207-a-restore-ends-sessions-links-and-short-lived-codes.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A restored database gives back access that was revoked after the backup was made,
and nothing in it says that it was revoked.

## Decision

1. Four revocations that are final (no row returns from revoked to live; a new
   grant is a new row) are recorded in `awcms_executed_erasures` (`sql/1330`,
   backfilled by `sql/1331`), by the trigger function of the erasures, in the
   revoking transaction: a role grant of a person or group, a business-scope
   assignment, a machine credential and a delegated access grant. An expiry is
   not recorded: the end date is in the restored row. That includes a delegated
   grant ended by the expiry sweep (reason `expired`, no actor).
2. They travel in the same list beside the backups, and `erasures:replay` repeats
   them with the same `--actor`, dry run and `--apply`. It only takes access
   away. A row the backup does not hold counts as `missing`.
3. A business-scope assignment that is the person's last scope limit in the
   restored database is **not** revoked, whoever acts. Ending it would widen
   what the person reaches, and a limit added after the backup is not there. It
   is counted as `would_widen`, stays open and is checked by hand.

## Alternatives

- Revoke every credential and grant after a restore: needs no list, but breaks
  every integration, and roles have to be granted again by hand.
- A second ledger and list: a second export, schedule and verification for the
  same need.

## Consequences

- When the ledger entry cannot be written, the revocation fails, as an erasure
  does (ADR-0202).
- The names `erasures:replay`, `export-erasures.sh`, `awcms_executed_erasures`
  and the list format stay. An older release refuses a list with the new kinds as
  a whole, so replay with the release that runs after the restore.
- The restored database has to be migrated before the replay (runbook step 4).
- The list shows revocations up to its last export (hourly as shipped).
- A repeated revocation can take the only owner role of a tenant, when the
  successor was granted after the backup. An apply says so, and the runbook says
  how to grant it again.
- A list written before `sql/1330` holds no revocation. The replay warns, and the
  runbook keeps the queries to review them by hand.
- A revocation that would widen access holds the outbound release until
  `--accept-open` is given.
- Not repeated, still reviewed by hand: deactivations (they can be reversed),
  group memberships and role permissions (deleted rows), BFF client secrets,
  engagement source tokens, channel connections and stop requests. Changed passwords
  and second factors: [ADR-0209](0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.md).
