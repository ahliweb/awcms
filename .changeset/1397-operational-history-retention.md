---
"awcms": minor
---

Run histories, event effect markers, daily rollups and theme preview sessions now have a retention period and are deleted by age (Issue #1397, owner decision of 31 December 2026): search index runs and sync push batches after 90 days, reporting rebuild and reconciliation runs and consumer effect markers after 180 days, daily event counts and visitor totals after 730 days, preview sessions 7 days after expiry. A legal hold stops the purge. Migration `sql/1430` adds indexes and `awcms_worker` grants. The first purge run deletes everything already older than the period.
