---
"awcms": minor
---

Executed erasures are now listed, so they can be repeated after a restore. Migration `sql/1180` adds `awcms_executed_erasures` (ids and times, the subject of a data subject request, and for a WhatsApp recipient erasure the keyed hashes of the number; kept 400 days) and `sql/1181` fills it with what the database still knows. An erasure now fails when its entry cannot be written.

**Operators:** schedule `deploy/backup/export-erasures.sh` hourly beside the backup (`deploy/cron/awcms.crontab`). `restore-postgres.sh --target` now exports the target's list before it overwrites the database. `restore-drill.sh` now fails without a fresh list. Expire off-site lists after 400 days. The command that replays the list is `bun run erasures:replay`.
