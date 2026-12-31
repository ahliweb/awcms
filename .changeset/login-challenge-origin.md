---
"awcms": patch
---

A session completed with a second factor now keeps the origin of the sign-in that created the MFA challenge or enrollment grant (ADR-0088). A challenge or grant with no recorded origin yields a session that cannot switch tenants. Adds `sql/1440`.
