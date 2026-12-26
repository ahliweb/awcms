---
"awcms": minor
---

channel_accounts: webhooks signed with the secret of a provider app can be verified (#2332). This covers a Facebook Page, an Instagram professional account, and a TikTok Business account. One subscription covers the accounts it lists; an account in a delivery that is not listed or not in use is dropped and counted. The secret is that of the tenant's own app, kept encrypted per tenant. Port `ChannelAppWebhookPort`, capability `channel_account` 1.8.0, table `awcms_channel_webhook_subscription_accounts` (`sql/1006`). No route or connector uses it yet. Revoking a connection now also ends the webhook subscriptions of its accounts.
