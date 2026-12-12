---
"awcms": patch
---

fix(workflow-approval): an overdue task whose node has no escalation config no longer holds the escalation batch (Issue #1972). The escalation job now clears `due_at` on such a task (a definition edited after the task was created) instead of skipping it and re-selecting it every pass, so up to `batchLimit` of them can no longer starve the tasks that really escalate. The semantics of workflow SLAs and of escalating tasks are unchanged.
