---
"awcms": minor
---

Staff can make a dated follow-up task for a lead, also for one that replied
(Issue #2337, ADR-0159, `sql/1023`, `sql/1024`): `POST
/api/v1/crm-follow-up/leads/{leadId}/tasks`, a form on the task page, and the new
permission `crm_follow_up.tasks.create`, which no existing role holds. A reply
stops the tasks of rules only; every other stop refuses and cancels both. The
free-text title is emptied when the task ends, and daily for a live task whose
lead was anonymized or is gone.

For API clients: in a task, `ruleId`, `ruleRevisionId`, `triggerKind` and `title`
can now be `null`, `source` (`rule` or `staff`), `createdBy` and `titleErasedAt`
are new, and an action can have the reason `staff_created`. `liveTasks` of a rule
simulation counts the tasks of rules only. `CrmLeadPort` gains
`listErasedLeadIds` (`crm_lead` 1.4.0).

Grant the permission only after `crm-follow-up:dispatch` runs this release: an
older dispatcher settles the reminder of a staff task as stopped.
