---
"awcms": minor
---

feat(omnichannel-inbox): a module of the app can declare a conversation source for the staff inbox (Refs #2322, ADR-0206 Proposed). Slice 1, contract and schema: `ModuleDescriptor.inboxConversationSources` (module contract 4.34.0) and four body-free events, `awcms.inbox_source.interaction.received`, `.reply.recorded`, `.consent.changed` and `.contact.erased`, whose closed payloads the outbox enforces. `sql/1232` lets `source_kind` hold a declared source key and adds `contact_ref`. The inbox does not project these events yet.
