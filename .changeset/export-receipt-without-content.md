---
"awcms": patch
---

A data subject export no longer keeps a copy of its rows for replays (#2417, ADR-0094).

- The stored `Idempotency-Key` record holds record ids only.
- A replay reads the rows again and answers with their current values: an erased or changed value is not repeated, and a deleted row is absent.
- Records stored before this upgrade keep their content until their retention removes them.
