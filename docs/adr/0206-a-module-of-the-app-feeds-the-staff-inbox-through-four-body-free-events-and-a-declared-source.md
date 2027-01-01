🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0206-a-module-of-the-app-feeds-the-staff-inbox-through-four-body-free-events-and-a-declared-source.id.md)

# ADR-0206 — A module of the app feeds the staff inbox through four body-free events and a declared source

- **Status:** Accepted
- **Date:** 2026-12-29
- **Decision maker:** the repository owner, 1 January 2027 (choice dialog in a working session; recorded on Issue #2322). Accepted as written.
- **Related:** Issue #2322; [ADR-0160](0160-omnichannel-inbox-is-a-rebuildable-body-free-staff-work-projection-over-verified-envelopes.md) and [ADR-0187](0187-crm-follow-up-stops-automatically-when-a-linked-contact-replies-through-a-port-crm-follow-up-provides-fed-by-an-event-the-inbox-projection-emits.md), which this refines; [ADR-0150](0150-inbound-omnichannel-events-enter-as-verified-redacted-envelopes-with-no-generic-interactions-store.md) N6; [ADR-0164](0164-descriptor-declared-email-categories-whatsapp-templates-and-a-data-driven-worker-category-allow-list.md).

## Context

`omnichannel_inbox` projects two channels, `telegram` and `website`. The limit
is written in a database CHECK (`sql/382`), in `SOURCE_KINDS` and in the list
of events the projector reads. ADR-0150 admits "a deployment's own module" as
the authority of a conversation, yet such a module cannot show its work queue in
the inbox without editing the inbox. Two things follow: the inbox does not know
that staff answered through another module, and one contact cannot hold two
conversations, because the reference of the conversation is also the reference
of the contact.

## Decision

1. **A source is declared in code.** A module adds
   `ModuleDescriptor.inboxConversationSources` (`sourceKey`, `label`,
   `description`; module contract 4.34.0). A key is 3 to 40 characters of
   lower-case snake case, unique across the composed registry, and never
   `telegram` or `website`. `bun run extension-points:check` refuses a
   declaration that breaks this, or a module that does not depend on
   `domain_event_runtime` or does not list the interaction event it publishes.
2. **Four neutral events, owned by the inbox as a contract.**
   `awcms.inbox_source.interaction.received`, `.reply.recorded`,
   `.consent.changed` and `.contact.erased`, version 1.0
   (`_shared/inbox-source-contract.ts`, AsyncAPI). A source module publishes
   them; the inbox appends none, and lists them in `events.publishes` only
   because the event registry requires a module to name every type.
3. **The payload is closed, and the outbox enforces it.** Ids, closed words and
   instants; a field outside the contract is refused by the builder and again
   when the event is appended. A refusal names contract fields, never a value.
4. **The contact is separate from the conversation.** An interaction carries
   `conversationRef` and `contactRef`. Consent and erasure name the contact, so
   they reach every conversation of that contact. Both references are UUIDs the
   source module mints at random (version 4 or 7, checked); a hash or name-based UUID of a number, a user
   name or a provider id is that identifier in another form and is not allowed.
5. **The database checks the shape, the code checks the registration.**
   `sql/1232` lets `source_kind` hold any well-formed key and adds
   `contact_ref` (required for a neutral source, NULL for the built-in two, and
   immutable). The built-in conversations keep their rows and behaviour.
6. **A reader believes an event only from the owner of its source.** The
   envelope's `producerModule` must be the module that declares `sourceKey`
   (`readInboxSourceEvent`, the only exported reader, which also checks the
   shape). An unknown or foreign source projects nothing.
7. **One order per contact.** A producer serialises per contact across all
   four events before it appends, although they use two aggregates.
   `event_sequence` is assigned at INSERT and visible at COMMIT.
8. **Two slices.** Slice 1 is the above: the contract and the schema. Slice 2
   is the projection and the rebuild, below.

## Slice 2 — the projection

Implemented as below. Where slice 1 left a point open, the narrower rule was
taken; each is part of what the owner accepts or changes with this ADR.

- **Same rules as the built-in channels.** Idempotent by value, so a
  redelivery, the SLA job's sweep and a rebuild converge on the same row, and a
  rebuild appends no event. The inbox reads each neutral event back from the log
  and believes it only through `readInboxSourceEvent`, except in the SLA
  sweep (next point).
- **The SLA sweep does not read the registry.** The job runs as `awcms_app`,
  and a registry import would give it the worker login too. The
  projector therefore stores the declaring module on the conversation
  (`source_module`, `sql/1371`), and the sweep applies a consent change or
  erasure only of that module, after the same shape check.
- **A reply** moves the response stamps, ends a wait that began at or before it,
  and starts the next wait from the first message received after it. A reply
  dated before the conversation's first message, or more than 5 minutes past
  its own recording, is ignored. It writes no history entry.
- **Meaning.** `opt_out` sets the contact's conversations to `opted_out`,
  `opt_in` back to `active`, erasure to `withdrawn` (terminal,
  also when a newer consent change was applied first).
- **History on insert.** A new conversation reads the contact's consent changes
  and erasure (the erasure first) and its own replies from the log.
- **Grants and guards (`sql/1360`).** `awcms_worker` gets `contact_ref` and the
  response stamps. The guard trigger moves the stamps only to what a real reply
  event of that conversation says, and the state provenance trigger accepts the
  consent and erasure events of the contact.
- **Channel accounts.** A source declares `channelProviders` (module contract
  4.40.0). An interaction that names an account of another provider, or none of
  the tenant, is not projected. With nothing declared, a source names no
  account.
- **One contact per conversation.** An interaction naming another contact than
  the conversation's is not projected. The conversation keeps its first account.
- **A disabled source module.** Its interactions and replies are not projected
  while it is off for the tenant; a later rebuild picks them up. Consent and
  erasure are always applied. Existing rows stay.
- **The derived `contact_replied` event** (ADR-0187) names `contact_ref` and the
  source key, only for a conversation with a channel account.
  `crm_follow_up` binds it to the neutral interaction through
  `readInboxSourceEvent`.
- **Screens and API.** The source filter and label list the declared sources.
- **Switching a source off.** Removing the declaration stops new projection;
  rows already there stay readable until retention removes them.

## Alternatives

- **One event type per module.** The inbox would have to learn each type, which
  is the edit this removes.
- **A port the source module calls inside its transaction.** It ties the source
  write to the inbox's tables and grants, and a failing projection would roll
  the source back. A rebuild would need a second path.
- **A table of registered sources, or a domain with one CHECK per module.** The
  database would then refuse an unregistered key as well. Both need a migration
  for each source and, for the table, a write into the inbox's table from
  another module. The writer of a conversation row is the projector, which
  already holds the registry.
- **Widen the CHECK to a fixed list.** Every new source edits the inbox.

## Consequences

- A derived module shows its work queue in the inbox without editing it.
  Events older than the rebuild window, or removed by event retention, are not
  replayed: an erasure removed from the log no longer closes a conversation
  created after it, so a producer publishes nothing about an erased contact.
- Any code in the process can append an event with any `producerModule`; the
  owner check of point 6 guards against mistakes, not against hostile code
  in the same build.
- A conversation without a channel account is tenant-wide, so a caller confined
  to a brand does not see it, as for website submissions.
- **Rollback.** Removing a declaration stops its source. The columns and grants
  of `sql/1232` and `sql/1360` can be withdrawn by a forward migration once no
  neutral row is left.

## Amendment — the worker role and reply events (Issue #2561)

`awcms_worker` appends `awcms.inbox_source.reply.recorded` only for a (source
key, module) pair registered in `awcms_inbox_worker_reply_sources`
(`sql/1520`). The table is written only by migrations and is empty. This adds
one step to point 1 for a source that records replies from a worker job, and
only for such a source.

The guard covers reply events only. No neutral source should be declared until
the other event types the worker role can append are restricted too. Without a
separate worker login the guard does not apply.

## Amendment — further limits on what the worker role writes

`sql/1540` applies the same registration rule to the neutral consent and erasure
events: one row per (source key, event type) in
`awcms_inbox_worker_reply_sources`, with the producer module. A row of
`sql/1520` keeps meaning the reply event. This meets the condition of the
amendment above, that the other event types are restricted before a neutral
source is declared, for the types that decide customer state and response times.
The worker role also appends no Telegram consent event, appends a website
withdrawal event only for a submission stored as withdrawn, sets neither `id`,
`event_sequence` nor `recorded_at` of a new event, and deletes only a
conversation that has been quiet for 30 days.
