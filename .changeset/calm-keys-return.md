---
"awcms": minor
---

After a restore, a person whose password or MFA changed after the backup was made has to set it up again: `erasures:replay` takes the old password away, and after an MFA change the factor and its recovery codes too (ADR-0209, Refs #2437). Migration `sql/1370` records each change (person, tenant and time, no secret) in the ledger of executed erasures; a password or second factor can now only be changed in a transaction with a tenant set. `bun run identity:reset-link --tenant=<code> --user=<tenant user id>` prints a one-time reset link for an account without a working mailbox. Replay a list that holds the new kinds with this release or a later one. Migration `sql/1372` links accounts that had no principal: such an account now signs in with the password of the person's address where that already has one. The migration stops when two accounts of one tenant share an address and one of them is not linked; run `bun run identity:principals:preflight` first.
