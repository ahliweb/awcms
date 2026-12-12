---
"awcms": patch
---

security(channel-accounts): an account may only be registered against the connection whose token actually owns it (Issue #2010; security audit M1 of PR #1952, a prerequisite of the Instagram Q10 production gate).

Instagram's token exchange read `user_id` from `GET /me` and dropped it, so the connection's `external_subject_id` stayed NULL and `createAccount` checked only the provider, the auth mode and `grant_state`. Because Instagram claims by registration (unverified, global across tenants), an operator holding one active Instagram connection of their own could register another business's professional account; that business then met `409 ACCOUNT_ALREADY_REGISTERED` for its own account. Publishing was never exposed — the adapter re-checks `/me` on every publish and answers `IG_ACCOUNT_MISMATCH` — and the flow is reachable only when `APP_ENV` is exactly `development` or `test`, so this was not a production exposure.

The exchanger now carries the subject it already read, the connection is bound to it at activation, and `createAccount` refuses an `externalId` that is not that subject with the generic `CONNECTION_MISMATCH`, which names no owner. For Instagram, whose only auth mode is `oauth2`, registering another business's account now requires holding that account's token.

The write goes through a new reviewed SECURITY DEFINER, `awcms_channel_connection_bind_subject` (`sql/999`, the pattern of `sql/426`), rather than a wider grant: `external_subject_id` is deliberately outside the UPDATE grant of `awcms_social_token` because the unclaimed-connection sweep rests on that column (`sql/478`). The definer writes NULL to a value once, never changes or clears a subject, is bounded to the same six social providers as the `sql/482` policies, and refuses a tenant argument that is not the transaction's. `security:readiness` pins it as the one definer the token role may execute; anything else reachable that way is still a finding.

A side effect the audit also named is now closed: an unclaimed Instagram connection falls under the 24-hour sweep it used to escape, because its subject is no longer NULL. A connection naming no subject is not gated, so providers whose grant names none, and rows written before `sql/999`, keep their behaviour. No API, event or schema contract changes; `CONNECTION_MISMATCH` is an existing refusal code.
