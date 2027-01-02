---
"awcms": minor
---

security(comments): a reply subscription is confirmed by mail and can be ended (#2592).

Asking for reply notifications now sends a confirmation mail with a confirm link and an unsubscribe link (limited per source, tenant, deployment and mailbox, and no mail when the limit cannot be counted; the public answer never changes). The unsubscribe link of an older mail keeps working, and ending a subscription cancels its confirmation mail when that still waits. New public `POST /api/v1/comments/subscriptions/confirm` and `/unsubscribe`, and the page `/comment-subscription`. An ended subscription is repeated by `erasures:replay` after a restore. No sender of reply notifications exists yet.

Migration `sql/2100` **deletes every reply subscription stored before it** (none could be confirmed or ended). Operator action to offer the mails: declare `APP_URL`, set `COMMENTS_EMAIL_HASH_KEYS`, `COMMENTS_SUBSCRIBER_ENCRYPTION_KEY` and `EMAIL_RECIPIENT_HASH_KEYS`, and give the tenant the `comments.reply_confirmation` template (`bun run email:templates:seed-defaults`, then edit as wanted). Without these, nothing is stored or sent. Without the subscriber encryption key a subscription is no longer recorded at all.
