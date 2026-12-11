---
"awcms": patch
---

hardening(profile-identity, tenant-admin, identity-access): `legalName` of a profile (create and update), `ownerDisplayName` of the tenant bootstrap and `displayName` of the partner registry go through the shared name normaliser (Issue #1940, MEDIUM-2 of the audit of #1935). Control, bidirectional and other invisible characters are removed; a value with nothing visible left, or one shaped like an email address, is refused with `400 VALIDATION_ERROR` (one fixed message, the value is never echoed); an `@` elsewhere, such as a brand name, is accepted. The existing 200-character bounds are unchanged. New shared function `normalizeNameAllowingAt`. Rows written before this change are not migrated.
