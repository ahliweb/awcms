---
"awcms": minor
---

security(identity_access): new self-service `POST /api/v1/auth/sessions/end-everywhere` ends every session of the calling person in every tenant they belong to, except the calling one, without changing the credential (#1644, S6 of #1531). Step-up required when the person has a second factor (ADR-0058), `Idempotency-Key` required, one `revokedCount` in the answer and no tenant id or name. The credential epoch is advanced; `sql/485` adds the SECURITY DEFINER `awcms_end_own_sessions_everywhere`, bound to the caller's own token hash and owned by the column-granted NOLOGIN role `awcms_session_containment`, which stamps the sessions revoked and writes one `own_sessions.ended_everywhere` audit row in each tenant under the existing tenant-isolation policies. New `security:readiness` check pins the function (body hash, executors, settings) and the role's grants.
