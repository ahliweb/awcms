---
"awcms": patch
---

Deletion by age now keeps the data-subject request records about a person whose processing is restricted. The archive marks each row it has written, so a held or undecided record is skipped by itself instead of holding back every younger one, and only an archived row is purged (ADR-0203, Refs #2463). Migration `sql/1320` adds the mark, its column grant and a database floor for the worker. Rows that are not tied to a person without a new identity rule are documented as out of scope.
