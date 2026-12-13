---
"awcms": patch
---

perf(email): the dispatcher reads only the suppressions of the rows it claimed

`fetchSuppressionIndex` read every suppression row of the tenant, once per
dispatch pass. A pass claims at most `EMAIL_DISPATCH_DEFAULT_LIMIT` (25) rows
and often one, so a tenant whose bounces and unsubscribes had accumulated paid
for all of them to send a single late message. PR #2059 narrowed the enqueue
path and left this one, claiming a pass amortized the cost over every claimed
row; that was too generous, and this is the correction.

The read now filters in the database on the `to_address_hash` of the rows the
pass actually claimed. Which message is held is unchanged: the hashes come from
the claimed rows themselves, the dispatcher still compares stored hash with
stored hash and computes none, so a hash missing from the answer means "not
suppressed" exactly as a missing map entry did. Legacy unkeyed suppressions
(ADR-0179) still hold, because their stored form is passed through untouched.

Batching is per claimed batch, one query per lane. It is an optimization and
not how correctness is reached: each row also asks for its own hash, a no-op
once the batch loaded it, so a lane that does not preload issues one query per
row and can never read a row as unsuppressed because nobody loaded it.

`email:dispatch` stays key-free. The query-shape invariant it needed lives in
`domain/hash-list-param.ts`, a file that holds no key material and imports
nothing, re-exported by `domain/email-recipient-hash.ts` for the callers that
hold the ring. The existing guard that the dispatcher's read imports no
`email-recipient` path is untouched, and now also checks that the shared file
can never reach the ring itself.
