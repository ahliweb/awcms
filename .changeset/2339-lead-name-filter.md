---
"awcms": minor
---

A lead can be found by a part of its name (Issue #2339). `GET /api/v1/crm-leads/leads`
and `GET /api/v1/crm-leads/leads/stage-counts` take `name`, 3 to 120 characters, in any
case, over every lead the caller may see. The search box of `/admin/crm-leads` uses it.
Before, that box searched the newest 200 leads only, and it also matched the stage, the
source and the pipeline; each of these has a filter of its own. There is no migration.
