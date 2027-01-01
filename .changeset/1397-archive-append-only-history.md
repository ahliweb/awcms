---
"awcms": minor
---

Three append-only histories are now archived and then deleted by `data-lifecycle:archive-purge`: business scope assignment events (730 days), tenant status transitions (730 days) and event replays (180 days). A row is deleted only after its archive copy is written, read back and verified.

Operator action (`sql/1590`): create the archive root on persistent, backed-up storage, place an empty `.awcms-archive-store` file in it, set `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` for the job to it, apply the migrations and do a dry run first. Without the variable or the file nothing of these three tables is archived or deleted, and the job ends `partial` once rows are due. The job never creates that root, and reads the covering artifacts back again before it deletes. `ops/run-job.sh` now refuses `data-lifecycle:archive-purge` when the variable points outside the mounted `var/`. Every archivable descriptor now verifies its artifact before marking or purging, and the local adapter writes directories 0700 and files 0600 (Issue #1397).
