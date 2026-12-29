---
"awcms": minor
---

When a provider ends the authorization for messages and comments, the account
stops and the people responsible are told.

- The account becomes `degraded` with the reason `AUTHORIZATION_ENDED`, the admin
  screen says what to do, and the stored tokens are erased.
- New job `channel-accounts:authorization-notice` (every 5 minutes): one email per
  authorization that ended, to the owners of the account. Run
  `bun run email:templates:seed-defaults` once for tenants that exist already.
- `social-publishing:token-refresh` now runs every 5 minutes instead of every
  hour. Install the new crontab. An outage of up to seven days no longer ends an
  authorization that has a refresh token.
