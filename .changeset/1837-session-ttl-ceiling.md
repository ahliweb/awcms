---
"awcms": patch
---

security(identity_access): follow-ups of the #1835 audit (#1837). `AUTH_SESSION_TTL_MIN` now has a 7-day ceiling (10080 minutes): `config:validate` refuses a larger value and the runtime falls back to the 120-minute default with a warning, so the 30-day purge counted from `expires_at` keeps the stored token hash, pseudonymised IP and browser label of an ended session bounded. A session revoked early is purged at `expires_at + 30 days` (owner decision, documented, no schema change). The four temporary-credential lifecycle descriptors carry `retentionMaxDays: 30`, and a test confines the tooling write excuse on those four tables to `scripts/security-readiness.ts`.
