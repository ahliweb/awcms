---
"awcms": patch
---

A website withdrawal now closes its conversation in the staff inbox. `website_engagement` records the aggregate type `website_engagement.submission`, but the inbox read `website_engagement_submission` (since v10.12.0): the database refused the change, the delivery dead-lettered, the 48-hour sweep did not select the event, and a projection rebuild stopped at it. The system sent no message to anyone through the inbox, which has no send path; staff saw the conversation as still open.

`sql/1550` re-creates `awcms_inbox_conversations_state_provenance` with the producer's value and settles, once, every website conversation whose withdrawal is already stored.

Operator action: run `bun run db:migrate` and deploy the application and the workers together. Nothing else is required. Old dead-lettered deliveries of `omnichannel_inbox.conversation_projector` may be replayed to clear them (`POST /api/v1/domain-events/deliveries/{id}/replay`); a replay changes no conversation.
