---
"awcms": minor
---

A tenant can store its own provider app for Instagram, Facebook or TikTok (Issue #2358, `sql/1410`). `PUT /api/v1/channel-accounts/provider-apps/{provider}` takes the app id and the app secret, and `DELETE` removes both. The secret is encrypted in the channel secret vault, is never returned, and only the token job's database role can read it. Both calls need the new permission `channel_accounts.provider_apps.configure`, an enrolled MFA factor, a fresh step-up and an `Idempotency-Key`; a support session and a machine credential are refused. `DELETE` also works while channel accounts are switched off. No admin screen and no connector uses the app yet, and every provider stays switched off.

**After you upgrade:** run `bun run identity-access:permissions:backfill` so tenants that exist already get the new permission.
