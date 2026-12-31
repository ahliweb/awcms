---
"awcms": minor
---

Run histories, event effect markers, daily rollups and theme preview sessions now have a retention period and are deleted by age (Issue #1397, owner decision of 31 December 2026): search index runs and sync push batches after 90 days, reporting rebuild and reconciliation runs and consumer effect markers after 180 days, daily event counts and visitor totals after 730 days, preview sessions 7 days after expiry. A legal hold stops the purge. Migration `sql/1430` adds indexes and `awcms_worker` grants. The database refuses the worker's delete of a younger push batch, and of an effect marker that is younger or still has a delivery.

**Deploy step.** The first purge run deletes everything already older than the period, and nothing is archived:

1. Pause the `data-lifecycle:archive-purge` cron line (or timer or platform task) and let a running one finish.
2. Deploy and apply the migrations.
3. Run `bun run data-lifecycle:archive-purge --dry-run` and read the eligible counts of each tenant.
4. Place legal holds on what has to stay. To keep what a sync node sent, hold `sync_storage.sync_inbox`, `sync_storage.sync_conflicts` and `sync_storage.sync_push_batches`, or the whole tenant.
5. Put the cron line back.
