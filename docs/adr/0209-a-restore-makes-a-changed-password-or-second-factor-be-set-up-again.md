🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.id.md)

# ADR-0209 — A restore makes a changed password or second factor be set up again

- **Status:** Proposed
- **Date:** 2026-12-31
- **Decision maker:** the behaviour was decided by the repository owner on issue #2437 (27, 28 and 31 December 2026). How it is built, below, is not yet accepted.
- **Related:** Issue #2437; [ADR-0202](0202-executed-erasures-are-kept-in-a-ledger-and-listed-beside-the-backups.md), [ADR-0207](0207-a-restore-ends-sessions-links-and-short-lived-codes.md), [ADR-0208](0208-a-restore-repeats-the-final-revocations-of-access.md), [`restore-drill.md`](../awcms/restore-drill.md).

## Context

A restored database holds the password and the second factor of the time of the
backup. Where a person changed them because somebody else knew them, that somebody
can sign in again. The owner decided:

- an account whose password, MFA or passkey changed after the backup sets it up
  again before it can sign in; this is not left to a manual review;
- when only the MFA or a passkey changed, the password is set up again too;
- an account without a working mailbox gets a one-time link that the operator
  prints on the server, and the audit log records it;
- an account whose MFA factor or passkey changed after the backup enrolls a new
  factor before the next sign-in, single sign-on accounts too (31 December 2026).

## Decision

1. Triggers record each change in `awcms_executed_erasures` (`sql/1370`), in the
   transaction that makes it: `password_changed` (a change or reset, not the first
   sign-in that copies the unchanged hash) and `mfa_changed` (a factor activated or
   disabled, or recovery codes issued). The entry holds the principal, the time and
   the tenant where it was made. It holds no secret.
2. These changes happen more than once, so their time is part of the unique key and
   of the comparison during the replay.
3. `erasures:replay` replaces the password by one that nobody knows, which also ends
   the sessions, and after an MFA change removes the factor and the recovery codes.
   The person uses "forgot password". A second run leaves a password that was set
   in the meantime alone, except when an entry of the person was still open:
   applying it then takes the new password away too.
4. `bun run identity:reset-link` prints a reset link for one account, for an
   operator with access to the server. It follows the refusals of the public route,
   and writes a `critical` audit event without the link.
5. After an MFA change the replay also marks the person
   (`awcms_principals.mfa_reenrollment_required_at`, `sql/1420`). While the mark is
   set, password sign-in, the choice of a tenant, a tenant switch and the single
   sign-on callback issue no session and no MFA challenge: they answer
   `MFA_ENROLLMENT_REQUIRED` with an enrollment grant, whatever the tenant's MFA
   policy says. Only the activation of a new factor clears the mark. Where
   enrollment is turned off (`AUTH_MFA_ENABLED`), the sign-in is refused with
   `MFA_DISABLED`. The grant of the callback has the origin `sso`, and the
   session after the enrollment is an `sso` session, so it cannot switch tenants.
6. The factor and the mark belong to the person in every tenant, so one tenant's
   identity provider does not vouch for the others (ADR-0088). An `sso` grant
   needs no password only when the person has no identity in another tenant.
   Otherwise `enroll/start` asks for the current password, which the replay has
   made void: such a person resets the password first. Where this tenant has
   password sign-in turned off, they sign in by password in another tenant and
   enroll there, or an administrator puts the identity on the break-glass list.
7. What was issued before the replay does not count after it. The replay drops a
   pending tenant selection; an enrollment grant issued before the mark is
   refused; no MFA challenge is accepted while the mark is set; and the callback
   reads the mark again, under the person's row lock, where it writes the
   session.

## Alternatives

- Make everybody set a new password after a restore: needs no ledger, but locks out
  every account, also those without a mailbox.
- A flag "must change the password" that sign-in checks: the old password would
  still be accepted as proof, which is what has to be prevented. The mark of
  decision 5 is different: the restored factor is removed first, and the mark
  only asks for a new one.
- Turn on the MFA-required policy of the tenants after a restore: it asks every
  account, and a person has one factor for all tenants.
- Keep the new password hash in the list: no reset needed, but credentials would lie
  beside the backups.

## Consequences

- A password or second factor can only be changed in a transaction with a tenant
  set. Without one, or when the entry cannot be written, the change fails.
- A person has one password for all tenants, so the entry of one tenant takes it
  away in all of them.
- The list shows changes up to its last export (hourly as shipped). A later change
  is lost with the database, and the old password works again.
- A change recorded under a tenant that the backup does not hold stays open as
  `unknown_tenant`. The same person may exist in another tenant with the old
  password, so the runbook checks it.
- `sql/1372` links every account that had no principal yet, because a change of its
  password would not be recorded. An entry whose person the restored database does
  not have is counted as `manual`, and the runbook says how to check it.
- There is no backfill: the time of earlier changes was not kept. A list written
  before `sql/1370` holds none. With a backup older than `sql/1370` the replay warns and
  counts one open entry on every run, and the runbook keeps the manual way.
- A deployment that has MFA turned off keeps the marked accounts out until
  `AUTH_MFA_ENABLED=true` and the MFA keys are set.
- There is no browser page for the enrollment or the challenge of a single sign-on
  sign-in: the callback answers with JSON. Until there is one, a person who only
  has single sign-on finishes with an API client, or an administrator lets the
  identity sign in by password for that step (runbook, step 7).
- The enrollment grant of a password sign-in or of a callback is as good as that
  sign-in: whoever holds the credential first sets up the new factor. The password
  is new by then; a single sign-on account of one tenant rests on that tenant's
  identity provider.
- A person of several tenants who has only single sign-on cannot enroll without a
  password, which costs an administrator step.
- With a backup or a list from before `sql/1370` nothing is marked. The runbook
  gives the statement that sets the mark by hand.
- Used MFA recovery codes are not recorded and work again. The runbook reviews them.
- No code in this repository stores a passkey today. The change that adds it must
  add its own trigger, and decide that enrolling a new passkey clears the mark.
