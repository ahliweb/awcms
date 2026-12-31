---
"awcms": minor
---

Tenants can now see and manage their own provider app (Instagram, Facebook or TikTok) on the new screen `/admin/channel-provider-apps` and list it with `GET /api/v1/channel-accounts/provider-apps` (metadata only: provider, app id, when and by whom changed; never the secret). Both need `channel_accounts.provider_apps.configure`. Saving an app switches no provider on, and no connector uses it yet (Issue #2358).
