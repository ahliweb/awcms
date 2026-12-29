---
"awcms": minor
---

feat(newsletter): an address that unsubscribed is deleted one year after that day, and an operator can remove an address. Until now both stayed without end.

- The scheduled job `data-lifecycle:archive-purge` deletes it. The year is fixed. Using the unsubscribe link again no longer changes the date.
- `/admin/newsletter` has "Remove", and the API has `DELETE /api/v1/newsletter/subscribers/{id}`. Of a suppressed address a keyed hash stays, so that it is still refused. A legal hold stops the removal.
- Module contract 4.32.0: a condition of `purgeableRows` may be `{ column, olderThanDays }`.

**For operators, before the first run:** the job deletes every address that left more than a year ago. Stop the job for the update, then count them with the new release: `bun run data-lifecycle:archive-purge -- --dry-run` deletes nothing and records a number for each table, which `/admin/data-lifecycle` shows per tenant. The number for `newsletter.subscribers` also holds requests nobody confirmed. Then start the job again. An `unsubscribed` row without a date gets the time of its last change (`sql/1230`), and from now on an import has to give the date.

**For operators, the permission:** `newsletter.subscribers.delete` is new and no existing role gets it. Give it to a role, or run `bun run identity-access:permissions:backfill -- --commit` for the owner roles.

**For operators, the key:** the hash uses `EMAIL_RECIPIENT_HASH_KEYS`. Without it a suppressed address cannot be removed. Keep a key in the ring while `bun run security:readiness` counts rows on it: when it is lost, a removed address can be entered again. After a restore from a backup, repeat the removals made since.
