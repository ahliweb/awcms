---
"awcms": patch
---

security(channel_accounts): ADR-0174 slice S1, the database half of social token ingress (refs #1473). Every connector flag stays off; nothing connects as the new role yet and no provider is called.

- `sql/479`: a new NOLOGIN, memberless role `awcms_social_token` for the future `social-publishing:token-exchange` and `social-publishing:token-refresh` jobs, with the dedicated-role session timeouts. It reads only social connections (six providers, never `revoked`), the OAuth state of a pending social connection, and each secret purpose only through the one column that references it; nothing of the accounts. It may INSERT only `provider_access_token`/`provider_refresh_token` secrets with no `created_by`, DELETE only secrets it can see, and UPDATE only a connection's token-pointer and lifecycle columns, along the legal transitions enforced by the new trigger `awcms_channel_provider_connections_social_token_guard` (`pending -> active | failed`, `active -> active | expired | failed`, a one-step version, the transaction clock). `awcms_social_dispatch` and `awcms_worker` are unchanged.
- `sql/478`: `awcms_channel_provider_connections.external_subject_id` (the Page id under one connection per Page), the authorisation-code foreign key becomes `ON DELETE SET NULL`, and an index for the new bounded `sweepUnclaimedConnections` (a social connection naming an external subject that no live account claims within 24 hours is revoked and its ciphertext deleted; runs on the OAuth-start write path).
- `eraseHandoffSecrets` deletes the code and verifier before their references clear, so the hand-off is erased under any role.
- `security:readiness` checks the new role's grant matrix and column grants, pins its six policies to their exact canonical expressions and its trigger body exactly, refuses an unreviewed policy, a definer, a membership or a relaxed timeout for it, and probes it in a rolled-back transaction.
