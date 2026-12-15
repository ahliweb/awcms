---
"awcms": patch
---

security(db): the app and worker roles bound their own transactions

Issue #1975. `statement_timeout` ends one statement; it says nothing about a
transaction that ran a fast statement and then sat on its row locks, its pool
slot and its work-class slot — waiting on external I/O inside the transaction,
or abandoned after the client went away.

Three dedicated job roles already carried such a bound (`sql/428`, `sql/437`,
`sql/479`). `awcms_app` and `awcms_worker`, which take far more locks than any
of them, carried none. `sql/190` gives both an
`idle_in_transaction_session_timeout`, a `transaction_timeout` (PostgreSQL 17+)
and a `statement_timeout` floor, and `security:readiness` pins all six values
and reports a per-database override that would take precedence.

The bounds are backstops well above any legitimate transaction, not latency
targets: the per-statement budget the client sends (15 s) is unchanged and still
wins over the role-wide floor.
