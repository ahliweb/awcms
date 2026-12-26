---
"awcms": patch
---

hardening(identity_access): a presented credential is checked before it costs a transaction, and forgot-password answers at one pace

- A bearer token or session cookie that is neither a session token nor a machine credential by shape gets the answer of a missing one, without database work: `401 AUTH_REQUIRED "Authentication required."` on the API (before: `"Session is invalid or expired."`; `400 TENANT_REQUIRED` for a malformed machine token is unchanged), the redirect to `/login` on admin pages. Every token this application has issued keeps working.
- An address that presents more than 30 unknown credentials within 60 seconds has its further unknown credentials looked up one at a time, whatever status the unknown ones were answered with, with a short queue. When the queue is full the answer is `429 RATE_LIMITED` with `Retry-After: 1`. People already signed in at that address are not slowed or refused. **For operators:** the log line `security.failed_credentials.source_slowed` marks the start; a client that polls with an expired token is the usual harmless cause. Behind a proxy without `TRUSTED_PROXY_ENABLED=true` everybody counts as one address, as for the other limits.
- `POST /api/v1/auth/password/forgot` now takes at least 500 ms (then the next multiple of 500 ms), whether or not the account exists. No connection is held while it waits.

No migration, no new setting.
