---
"awcms": minor
---

A provider connection is authorized for one purpose: publishing or conversation
(messages and comments). Only the publishing job can read a publishing token, and
only the reply job a conversation token.

- An account becomes connected when the provider names exactly that account.
- `PUT /api/v1/channel-accounts/accounts/{id}/connection` gives an account a new
  authorization after the old one ended.
- A capability for messages or comments needs the scopes the person granted. On a
  publishing connection of a Facebook Page, Instagram or YouTube account these
  capabilities are refused now.
- An authorization has to be finished in the session that started it. One that is
  open during the upgrade has to be started again.
- No connector for conversations is installed yet.
