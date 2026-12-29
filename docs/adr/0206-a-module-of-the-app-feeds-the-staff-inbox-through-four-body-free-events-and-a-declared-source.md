🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0206-a-module-of-the-app-feeds-the-staff-inbox-through-four-body-free-events-and-a-declared-source.id.md)

# ADR-0206 — A module of the app feeds the staff inbox through four body-free events and a declared source

- **Status:** Proposed
- **Date:** 2026-12-29
- **Decision maker:** not yet accepted. Issue #2322 sets the goal and the scope; the mechanism below is proposed for the owner to accept.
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
8. **Two slices.** Slice 1 is the above: the contract and the schema. Nothing
   consumes the events, so publishing one records it and projects nothing.
   Slice 2 is the projection and the rebuild.

## What slice 2 must settle

- **Grants and guards.** `awcms_worker` gets `contact_ref`, and, for a staff
  reply, the response stamps it may not write today (`sql/382`, `sql/384`: "a
  compromised dispatcher cannot fake a response"). That may only be allowed
  when the row names a real reply event of that conversation, the way a
  customer state names its event. The state provenance trigger needs the same
  rule for neutral consent and erasure.
- **The contact's history on insert.** When slice 2 creates a conversation it
  reads the contact's consent changes and erasure from the log, not only those
  of the conversation, so a new conversation of an erased or opted-out contact
  does not start as `active`.
- **Which channel accounts a source may name.** Today any account of the tenant
  is accepted. An account decides the brand scope of the row and whether
  `contact_replied` is emitted for it, so slice 2 must say which providers or
  owners a source may name.
- **A disabled source module.** Whether events of a module that is switched off
  for the tenant are projected, and what happens to its existing rows.
- **Meaning.** `opt_out` sets the conversations of the contact to `opted_out`,
  erasure to `withdrawn` (terminal), a reply ends the wait and is the response
  the SLA measures. An event that arrives before its conversation is read back
  from the log, as for Telegram.
- **The derived `contact_replied` event** (ADR-0187) names `contactRef`, which
  for a neutral source is `contact_ref`, not the conversation reference, and is
  still emitted only for a conversation with a channel account.
- **Screens.** The source filter and label list the declared sources.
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

- A derived module can publish today and will be projected once slice 2 lands.
  Events older than the rebuild window are not replayed.
- Any code in the process can append an event with any `producerModule`; the
  owner check of point 6 guards against mistakes, not against hostile code
  in the same build.
- A conversation without a channel account is tenant-wide, so a caller confined
  to a brand does not see it, as for website submissions.
- **Rollback.** Before slice 2 nothing writes a neutral row; a forward
  migration can restore the two CHECKs of `sql/382`.
