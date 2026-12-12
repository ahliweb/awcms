---
"awcms": patch
---

test(channel_accounts): prove the subject-binding registration gate against a real database

Issue #2063 (follow-up to the audit of PR #1952, Issue #2010): the
`CONNECTION_MISMATCH` refusal that `createAccount` raises when a connection's
bound `external_subject_id` differs from the account being registered had no
coverage on a real PostgreSQL. The existing hand-off fixture activates a
Facebook grant, and `sql/999` binds `instagram` alone, so the gate could never
be reached from it.

Adds one integration test that seeds an active Instagram connection with a
bound subject and proves three things: another business's professional account
is refused, the account the token really belongs to is admitted, and a
connection naming no subject still admits any account.
