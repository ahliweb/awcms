---
"awcms": patch
---

fix(edge-cache, telegram, tenant-admin, ui, ci): results are checked before they are accepted.

- The edge cache purge counts only status 200 as success and does not follow a redirect. A purge endpoint that answers another 2xx, such as 204, is now held like any unexpected answer: the queue waits and the job exits 1.
- A Telegram dispatch pass renews only the lease it claimed, so a row claimed again is sent by one pass.
- `PATCH /api/v1/settings` answers 400 for a time zone this runtime does not know. Stored values stay readable, and sending the stored value back is accepted.
- The subject requests screen has its own message for a proposal that is no longer due, and the API answer says the same: keep the request pending when a legal hold is the cause, otherwise reject it.
- The secret scanner pilot fails when a scan leaves no report, or an empty one after it reported findings.

Refs #2395
