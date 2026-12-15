---
"awcms": patch
---

security(reporting): the runtime role `awcms_app` no longer holds DELETE on `awcms_reporting_export_runs` (Issue #2109, `sql/948`). Only the retention purge, run as `awcms_worker` within the `sql/191` floor, can delete an export run. Writer inventory recorded in the reporting module README (en/id); `security:readiness` pins the narrower grant (SELECT, INSERT, UPDATE) so a widened grant fails the runtime-role grants check.
