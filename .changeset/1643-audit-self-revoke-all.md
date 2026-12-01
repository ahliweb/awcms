---
"awcms": patch
---

security(identity_access): the self-service "sign me out everywhere else" (`POST /api/v1/auth/sessions/revoke-all`) is now audited (#1643, S5 of #1531). `revokeOtherOwnSessions` writes one `identity_access` / `own_sessions.revoked_all` audit entry (`severity: info`, actor and subject = the caller) in the same transaction as the revocation, also when nothing else was live, with ids and a count only (`revokedCount`, up to 100 `revokedSessionIds`, `revokedSessionIdsTruncated`) — never a token, token hash, IP or User-Agent. The response is unchanged.
