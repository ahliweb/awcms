---
"awcms": patch
---

Deletion by age now keeps the data-subject request records about a person whose processing is restricted. The archive marks each row it has written, so a held or undecided record is skipped by itself instead of holding back every younger one, and only an archived row is purged (ADR-0203, Closes #2463). Migration `sql/1320` adds the mark, its column grant, a guard that keeps the application role from setting it, and a database floor for the worker (marked, decided and at least 730 days old). Migration `sql/1321` makes lead retention and its notice also hold the surviving lead of a merge when only the absorbed lead is linked to a restricted person. Out of scope, and documented: rows that are not tied to a person without a new identity rule, and records of authority and of who acted (delegated access grants, workflow instances and history).
