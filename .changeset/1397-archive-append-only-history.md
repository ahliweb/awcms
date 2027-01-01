---
"awcms": minor
---

Three append-only histories are now archived and then deleted by `data-lifecycle:archive-purge`: business scope assignment events (730 days), tenant status transitions (730 days) and event replays (180 days). A row is deleted only after its archive copy is written, read back and verified.

Operator action (`sql/1590`): set `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` for the job to a persistent, backed-up directory, apply the migrations and do a dry run first. Without the variable nothing of these three tables is archived or deleted, and the job ends `partial` once rows are due. Every archivable descriptor now verifies its artifact before marking or purging (Issue #1397).
