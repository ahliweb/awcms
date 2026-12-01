---
"awcms": patch
---

security(identity_access): a login lockout now ends the person's live sessions (#1641, S3 of #1531). The failed attempt that locks the principal advances `awcms_principals.credential_epoch` in the same statement, so every earlier session is refused in every tenant from its next request; in the tenant where the failure happened the identity's live sessions are also stamped `revoked_at` and one `identity_access` / `sessions.ended_by_lockout` audit entry (ids and a count only) is written. Applies to tenant login, tenantless login and the self-service current-password check (which ends the requesting session too). Every failure-counting path now goes through `countLoginFailure`. No schema or API change.
