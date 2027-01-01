---
"awcms": patch
---

Restrict what the `awcms_worker` database role can write (`sql/1540`). For that role: a consent or erasure event of a module's inbox source now needs a registration per event type in `awcms_inbox_worker_reply_sources`, as the reply event does; a Telegram consent event is not accepted; a website withdrawal event is accepted only for a submission stored as withdrawn; the insert on `awcms_domain_events` is a column grant without `id`, `event_sequence` and `recorded_at`; and an inbox conversation can be deleted only 30 days after its last inbound message, a time the role cannot move backwards.

Action for derived apps: a worker job that appends a neutral consent or erasure event must add its registration row (with `event_type`) in a migration. Custom worker code that appends Telegram consent events or supplies `id`, `event_sequence` or `recorded_at` is now refused.
