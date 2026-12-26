---
"awcms": minor
---

Staff can make a dated follow-up task for a lead, also for one that replied
(Issue #2337, ADR-0159, `sql/1023`, `sql/1024`): `POST
/api/v1/crm-follow-up/leads/{leadId}/tasks`, a form on the task page, and the new
permission `crm_follow_up.tasks.create`, which no existing role holds. A reply
stops the tasks of rules only; every other stop refuses and cancels both. The
free-text title is emptied when the task ends, and daily for a live task whose
lead was anonymized or is gone; a legal hold on the follow-up records delays both.

For API clients: in a task, `ruleId`, `ruleRevisionId`, `triggerKind` and `title`
can now be `null`, `source` (`rule` or `staff`), `createdBy` and `titleErasedAt`
are new, and an action can have the reason `staff_created`. `liveTasks` of a rule
simulation counts the tasks of rules only. `CrmLeadPort` gains
`listErasedLeadIds` (`crm_lead` 1.4.0).

Everyone who holds `crm_follow_up.tasks.read`, machine credentials included, can
read the title of an open staff task. It is free text and can name the prospect.

Upgrade in this order: the migrations, the jobs snapshot on every host, the web
application. Grant the permission, or run `identity-access:permissions:backfill`
(it gives it to every owner role), only after that: an older dispatcher mails the free-text
title of a staff task, or settles its reminder as stopped when the lead replied
before. The owner role of a tenant created after the migration gets the permission
at once. To roll back: the web application first, then cancel every open staff
task, and the jobs last (ADR-0159).
