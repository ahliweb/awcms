---
"awcms": patch
---

fix(data-lifecycle): the scheduled age purge (`data-lifecycle:archive-purge`) no longer deletes rows that still count. It chose rows by age alone, so confirmed, unsubscribed and suppressed newsletter subscribers were deleted 30 days after they signed up. Active OMES servers, enrolled OMES workers, the OMES repository setting and open OMES requests, jobs and approvals went the same way after their own periods. Each table now states which old rows may go, a gate refuses a table that does not, and the dry run counts exactly what the purge deletes. No retention period gets shorter; periods count from the end of a row where it has one. Worker results are now really kept for their 730 days, and their jobs with them. Support access grants that an audit event still names no longer block the purge of the others.

Migration `sql/1210` adds four delete policies for the job's database role, a few column reads, and takes away its right to delete the OMES repository setting. Apply it before the new release starts, as usual. Stop a job of the older release first: against the new schema it spares the rows of those four tables that still count, and for the repository setting it reports a failure and ends as `partial`, but in every other table it still deletes by age.

**For operators:** if the job was scheduled before this release, rows may already be missing. How many can be counted per table from the audit events with action `purge`; `docs/awcms/data-lifecycle.md` has the query. The rows themselves can only come from a backup, and whether to restore them is the operator's decision. This was not checked for any deployment.
