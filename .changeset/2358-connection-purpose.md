---
"awcms": minor
---

A provider connection is authorized for one purpose: publishing or conversation
(messages and comments). Of the two jobs that use a token, the publishing job
reads publishing tokens only and the reply job conversation tokens only. The web
application, the token jobs and the key rotation still read both.

- Run the migrations before the new code starts: the new code fails without the new
  columns. The previous release works on the migrated database.
- Connections that exist become publishing connections. The scopes of their tokens
  are not verified.
- An account becomes connected when the provider names exactly that account.
- `PUT /api/v1/channel-accounts/accounts/{id}/connection` gives an account a new
  authorization after the old one ended.
- A capability for messages or comments needs the scopes the person granted. On a
  publishing connection of any social provider these capabilities are refused now.
- An authorization has to be finished in the session that started it. One that is
  open during the upgrade has to be started again.
- No connector for conversations is installed yet.
