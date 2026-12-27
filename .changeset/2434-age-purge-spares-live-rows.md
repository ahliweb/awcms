---
"awcms": minor
---

fix(data-lifecycle): the scheduled age purge (`data-lifecycle:archive-purge`) no longer deletes rows that still count. It chose rows by age alone. Each table now states which old rows may go (`purgeableRows`, module contract 4.30.0, also in `GET /api/v1/data-lifecycle/registry`), a gate refuses a table that does not, and the dry run counts exactly what the purge deletes. No retention period gets shorter; periods count from the end of a row where it has one. OMES worker results are now really kept for their 730 days, and their jobs with them. A decommissioned OMES server is purged after its enrollments, deployments and posture, and a heartbeat no longer postpones that. Support access grants that an audit event still names no longer block the purge of the others.

**For module authors:** a `generic` lifecycle descriptor without `purgeableRows` fails the gate, and the job deletes nothing from its table.

**For operators, before the update:** stop the old job first (the crontab line with `data-lifecycle:archive-purge`, or the systemd timer you made for it), then apply `sql/1210`, and start the job again with the new release. The migration adds delete policies on five tables and takes away the job's right to delete the OMES repository setting. From every other table an old job still deletes by age.

**For operators, what may be missing:** where the job was scheduled, it may have deleted confirmed, unsubscribed and suppressed newsletter subscribers (since `v10.0.0`), password reset links and re-sent invitations that were still valid, export and erasure requests waiting for approval, and, since `v10.4.0`, these OMES rows: servers in use, enrolled workers, open requests and jobs, worker results, undecided AI egress approvals, deployment and posture rows, and the repository setting. `docs/awcms/data-lifecycle.md` lists the period of each and a query that counts the deleted rows. The rows themselves can only come from a backup, and whether to restore them is the operator's decision. This was not checked for any deployment.
