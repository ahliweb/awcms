---
"awcms": patch
---

feat(omnichannel_inbox): daily summary of unassigned SLA breaches (#1164, ADR-0160 K19.12).

A conversation nobody holds used to breach in silence. Once per tenant per UTC day (first `omnichannel-inbox:sla` run at or after 01:00 UTC) the people holding `conversations.assign` tenant-wide are told, through the existing `workflow_notification` e-mail outbox port, how many open or pending, breached, unassigned conversations lie within the scopes they cover (permission + scope, K19.11): an unconfined holder sees all, a confined holder only their scopes. The notice carries one count (template `omnichannel_inbox.sla_unassigned_daily`, variable `unassignedBreachedCount`); a tenant without the template gets nothing. `sql/474` adds `awcms_inbox_sla_summaries` (one counts-only row per tenant per day, RLS FORCE) as the idempotency key; the row and the outbox rows commit together under an advisory lock. Audited as `sla_summary.produced`. `assigneeEligibility` gains an optional permission-key parameter (default unchanged). No new endpoint, flag or permission.
