---
"awcms": patch
---

security(readiness): the trigger pins now see a column list, a `WHEN` condition and trigger arguments

`pinTriggerFunction` read the `tgtype` bits alone, and those bits carry
ROW/BEFORE/INSERT/DELETE/UPDATE and nothing else. A guard recreated as
`BEFORE INSERT OR UPDATE OF <another column>` kept every bit the pin examined
and simply stopped running for the write it exists to refuse; `WHEN (false)`
did the same more cheaply; and because a trigger function's signature is always
`()`, an added argument changed what the pinned body received without changing
the body. All three are findings now. A pin may declare the narrowing it
accepts (`columns`), and exactly one does: sql/480's set-once trigger on
`awcms_channel_provider_connections.external_subject_id`.

`GUARDED_TABLE_TRIGGER_SETS` also gains the ten tables that carried a pinned
trigger but were never pinned as a SET, so a second trigger ordered after the
guard — which can rewrite `NEW` once the guard has passed — is a finding on
them too.
