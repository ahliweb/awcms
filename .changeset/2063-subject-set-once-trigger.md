---
"awcms": patch
---

security(channel_accounts): set-once on a connection subject is now a property of the column

Issue #2063 item 4 (review of PR #2060, finding S3). `external_subject_id` is
the column the unclaimed-connection sweep and its retention floor rest on, and
four BEFORE UPDATE guards already refused to let it move — but all four act for
`awcms_social_token` alone, and the definer of `sql/999` only binds through its
own body. Any other writer met nothing.

`sql/480` adds a trigger that refuses every change to a non-NULL
`external_subject_id`, whoever the writer is, including the table owner.
`NULL -> value` stays open, because that is the binding itself; clearing is
refused, because that is the transition that lifts a row out of the floor.
`security:readiness` pins the trigger, so a dropped one becomes a finding
instead of going unnoticed.

No behaviour changes for any existing code path: nothing in `src/` updates that
column.
