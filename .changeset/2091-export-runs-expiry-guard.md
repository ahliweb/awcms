---
"awcms": patch
---

The runtime role can no longer move the retention clock of an export run backward (Issue #2091, follow-up of #1969). `sql/192` adds a `BEFORE UPDATE OF expires_at` guard trigger on `awcms_reporting_export_runs`, in the pattern of `sql/998`: for `awcms_app` and its members an UPDATE that sets `expires_at` earlier, or clears a stamped value to NULL, is refused with `23514`; a failed run (NULL clock) may only be stamped with a value that is not in the past. Moving the clock forward, and any statement that does not name `expires_at` (the data-subject erasure path), are unaffected, as is the worker's purge. `security:readiness` pins the trigger and the closed trigger set of the table.
