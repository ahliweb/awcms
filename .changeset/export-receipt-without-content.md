---
"awcms": minor
---

A data subject export no longer keeps a copy of its rows for replays (#2417, ADR-0094).

- The stored `Idempotency-Key` record holds record ids only.
- A replay reads the rows again and answers with their current values: an erased or changed value is not repeated, and a deleted row is absent. A table whose rows carry no `id` is named under `withheld`; make a new request to read it.
- A replay is recorded in the audit trail as a disclosure of the same request (`replay: true`).
- Of two concurrent first requests with one key, one is answered and the other gets `409 IDEMPOTENCY_CONFLICT`; retry it.
- **Upgrade:** `sql/1170` deletes the stored export answers (temporary copies, not the data itself) and adds a database CHECK. No step is needed afterwards; on a very large installation run it in a quiet window, because idempotent writes wait while it holds the table. An instance still on the previous release during a rolling upgrade has its export refused until it is replaced; no other route is affected.
