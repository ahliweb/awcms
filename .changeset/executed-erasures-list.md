---
"awcms": minor
---

Executed erasures are now listed, so they can be repeated after a restore. Migration `sql/1180` adds `awcms_executed_erasures` (ids and times, and for a WhatsApp recipient erasure the keyed hashes of the number; kept 400 days) and fills it with what the database still knows. An erasure now fails when its entry cannot be written.

**Operators:** schedule `deploy/backup/export-erasures.sh` hourly beside the backup (`deploy/cron/awcms.crontab`). `restore-postgres.sh --target` now exports the target's list before it overwrites the database. Replaying the list is still done by hand (#2404).
