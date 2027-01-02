/**
 * Global capability contract version registry (Issue #741, epic #738
 * `platform-evolution`, Wave 1, ADR-0015).
 *
 * `ModuleCapabilityContract.provides`/`.consumes` (`module-contract.ts`,
 * Issue #681/ADR-0011) name capabilities as plain strings with NO version
 * — sufficient for the in-monolith ports-and-adapters pattern ADR-0011
 * defines, where a source-boundary test
 * (`tests/module-boundary.test.ts`) is enough to keep provider and
 * consumer in sync, because both sides always ship in the same build. That
 * test was named here before it existed in this repo — the sentence came over
 * from awcms-mini with the registry, the test did not, and the stated safety
 * net for this whole model was imaginary until 2026-07-26. It now exists, and
 * asserts every cross-module import is declared as a dependency, declared as a
 * capability consumption, or explicitly excused with a reason. A
 * derived repository's compatibility manifest (ADR-0015) needs something
 * ADR-0011 deliberately doesn't: a way to declare "I was written against
 * version X of capability Y" and have that checked against a NEWER base
 * release that might have changed the port's shape — the two sides no
 * longer ship in the same build once a derived repository vendors an
 * older base checkout.
 *
 * This is a FIFTH independent versioning scheme (see `module-
 * contract.ts`'s own `MODULE_CONTRACT_VERSION` doc comment for the first
 * four: package release, REST contract, event contract, module descriptor
 * contract — all ADR-0008/#741 precedent) — one SemVer per capability
 * KEY, bumped only when that capability's own port interface
 * (`_shared/ports/*.ts`) shape changes:
 *
 * - **MAJOR** — the port interface's method signature changes in a
 *   breaking way (parameter removed/retyped, return shape changed).
 * - **MINOR** — a new optional method/field is added to the port
 *   interface, backward-compatible for existing adapters.
 * - **PATCH** — documentation-only clarification.
 *
 * Every capability a BASE module `provides` today is listed here at
 * `1.0.0` — a first declaration (same "not a stability milestone, just
 * the first assigned number" framing `MODULE_CONTRACT_VERSION` documents
 * for itself), not a claim these ports have reached some maturity bar.
 * Adding a new base capability: add one entry here in the SAME PR that
 * adds the `provides` string to the owning module's `module.ts` — this
 * registry is intentionally a flat, hand-maintained map (mirrors
 * `ALLOWED_PUBLIC_OPERATIONS`/`ROUTE_PARITY_EXEMPTIONS` in
 * `scripts/api-spec-check.ts`: one reviewed list everyone sees in the
 * diff, not an implicit convention).
 *
 * A derived repository's OWN capabilities (things it `provides` from its
 * own contributed modules, e.g. the fixture's `example_crm_directory`)
 * are NOT expected to appear here — this registry only versions
 * capabilities the BASE repository provides. A derived repository's
 * compatibility manifest declares versions for its OWN capabilities
 * directly (self-consistency, checked against the manifest's own
 * `capabilities.provides` list) — see
 * `src/modules/module-management/domain/extension-compatibility.ts`.
 */
export const CAPABILITY_CONTRACT_VERSIONS: Readonly<Record<string, string>> =
  Object.freeze({
    // profile_identity provides (Issue #748, epic #738 platform-evolution
    // Wave 2) — no in-repo consumer yet, same "port defined ahead of
    // consumer wiring" precedent as `legal-hold-guard-port.ts`.
    party_directory: "1.0.0",
    // media_library provides (ADR-0036 media-library ownership inversion — the
    // media registry EXTRACTED out of news_portal). Its owning System Foundation
    // module (`media_library`) ships in this base, consumed by `blog_content`
    // (optional) and `news_portal` (required), so this base honestly declares the
    // port version here — first assigned number, not a stability milestone. This
    // key SUPERSEDES `news_media` (retired): the provider changed AND the port
    // lost a method (`isFullOnlineR2ModeActiveForTenant`), so any consumer pinned
    // to `news_media` must fail loudly rather than silently bind to a port that no
    // longer asks the question it asked.
    //
    // The other content capability `public_content` (blog_content provides it)
    // remains unlisted — out of scope for this change. `social_publishing` is
    // listed at the end of this map since Issue #1145 gave it a provider.
    // `1.1.0` (Issue #1145, residual L8 of ADR-0157) ADDS the exported
    // `MediaPublicationRecheckPort` (the social dispatcher re-checks a media
    // object's availability and rights just before a provider call).
    // `MediaLibraryPort` is unchanged: a new interface, a MINOR bump.
    media_library: "1.1.0",
    // seo_facts provides (ADR-0038 seo_distribution admission — the DISCOVERY
    // scope, adapting awcms-micro ADR-0028). Owned (provided) by `blog_content`
    // and consumed by `seo_distribution` (optional), both shipping in this base,
    // so the port version is honestly declared here. `1.1.0` (not `1.0.0`) is the
    // first assigned number for this base: the port ships with the
    // `summarizePublicResourceFacts` roll-up + `offset`/`order` list options that
    // awcms-micro added as its own 1.1.0 minor, so declaring 1.0.0 would understate
    // the shape a consumer actually binds against. Not a stability milestone.
    seo_facts: "1.1.0",
    // email provides (Wave 2 delta auth) — consumed by `identity_access`'s
    // password-reset flow, which cannot import `email`'s application tree
    // directly (that would close a cycle: `email` depends on
    // `identity_access`). First assigned number, not a stability milestone.
    auth_notification: "1.0.0",
    // email provides (#1044) — the port and its adapter pre-date this entry
    // (the workflow `notify` node's seam); it is listed now because
    // `hr_workforce` is the first module to consume it, telling a correction's
    // requester the outcome. First assigned number, not a stability milestone.
    // 1.1.0 (#1165 audit, additive): `enqueueNotification` returns
    // `{ queued }` so a caller can tell "no template, nothing queued" from sent.
    workflow_notification: "1.1.0",
    // erasure_notice_mail is provided by `email` and consumed, optionally, by
    // `data_lifecycle` (Issue #2405): whether a notice about an automatic erasure can go
    // to an address. First assigned number.
    erasure_notice_mail: "1.0.0",
    // direct_address_mail is provided by `email` and consumed, optionally, by
    // `comments` (Issue #2592): one transactional mail to a typed address. First
    // assigned number.
    direct_address_mail: "1.0.0",
    // staff_availability is provided by `hr_workforce` (Issue #946, ADR-0132) and
    // consumed, optionally, by `booking` (Issue #949). First assigned number.
    staff_availability: "1.0.0",
    // processing_restriction is provided by `data_lifecycle` (Issue #2403,
    // ADR-0203) and consumed by `hr_workforce`, `hr_commission` and `hr_payroll`.
    // 2.1.0 (Issue #960): `AskingProcessing` gains `payroll_run`. 2.0.0 (Issue
    // #2462, MAJOR): `restrictedProfiles` returns a map from profile to the id of
    // the restriction in force, not a set.
    processing_restriction: "2.1.0",
    // commission_accrual is provided by `hr_commission` (Issue #951, ADR-0132) and
    // bound by a downstream sale-attribution adapter. The port shipped with
    // `accrue` alone and was not listed here; Issue #1109 adds `void` (a new
    // method on the port: MINOR) and declares the key for the first time, so
    // `1.1.0` is the first assigned number: `1.0.0` is the accrue-only shape.
    // 2.0.0 (Issue #1095, MAJOR): the record the port returns is MASKED. The
    // `amount` and `employmentId` fields were REMOVED, because the port performs
    // no sensitive-read audit and earnings are financial data about a person.
    // 2.1.0 (Issue #2462): two outcomes were ADDED to `accrue`,
    // `processing_restricted` and `restriction_unknown`.
    commission_accrual: "2.1.0",
    // commission_intake is provided by `hr_commission` (Issue #1189, ADR-0147): the
    // port an EVENT-DRIVEN consumer (one running as `awcms_worker`) submits a
    // commission request through, because the worker may not touch the accrual
    // ledger. `commission_accrual` is unchanged. First assigned number.
    commission_intake: "1.0.0",
    // commission_subject_scope is provided by `hr_commission` and consumed by
    // `data_lifecycle`: whether the caller of a subject export may see the
    // commission of that person (port `commission-subject-scope-port.ts`). First
    // assigned number.
    commission_subject_scope: "1.0.0",
    // tenant_admin provides (ADR-0060) — the office hierarchy resolver behind
    // `business_scope_hierarchy`. The port itself is unchanged from the day it
    // landed (#180); what changed is that a BASE module finally provides an
    // adapter for it, so it belongs in this registry for the first time. First
    // assigned number, not a stability milestone.
    business_scope_hierarchy: "1.0.0",
    // booking is provided by the base `booking` module (ADR-0131); its port is
    // `_shared/ports/booking-port.ts`. First entry in this registry, because the
    // port is the first one a downstream adapter (the commerce adapter of a
    // derived store) asks to GROW: `1.0.0` is the shape of Issue #941 (quote,
    // hold, confirm, cancel, reschedule) and `1.1.0` (Issue #1108) ADDS `checkIn`,
    // `checkOut`, `markNoShow`, `get`, `getOffering`, `listOfferings` and the
    // anonymous `availability` read, plus the refusals `CHECK_IN_TOO_EARLY` and
    // `NO_SHOW_TOO_EARLY`. No existing signature changed (a MINOR bump).
    booking: "1.1.0",
    // whatsapp_delivery is provided by the base `whatsapp_delivery` module
    // (ADR-0133), port `_shared/ports/whatsapp-delivery-port.ts`. `1.0.0` was the
    // shape of Issue #963; `1.1.0` (Issue #1141, ADR-0148 section 4) ADDS the
    // optional `senderAccountId`, `inReplyToMessageId` and `businessScope` inputs
    // and the refusals `SENDER_UNAVAILABLE`, `SENDER_AFFINITY_CONFLICT` and
    // `REPLY_TARGET_UNKNOWN`. No existing signature changed (a MINOR bump), so
    // booking and the commerce adapter behind `awcms-one`'s mode router compile
    // and behave unchanged. First entry for this key. `1.2.0` (Issue #1231 M4,
    // owner decision option (c)) ADDS the refusals `CONSENT_SCOPE_REQUIRED` and
    // `BUSINESS_SCOPE_UNRESOLVED` (a marketing message's scope must resolve): a
    // marketing opt-in now covers the brand (business scope) it was collected for
    // only. No signature changed (a MINOR bump); a consumer that maps an unknown
    // reason to a coarse code (booking) is unchanged. `1.3.0` (Issue #1143) ADDS
    // the refusals `TEMPLATE_NOT_APPROVED` and `OUTSIDE_SERVICE_WINDOW`, returned
    // only for a tenant-owned Meta Cloud API sender. No signature changed.
    // `1.4.0` (Issue #2324) ADDS the refusal `TEXT_TOO_LONG`: a value over its
    // limit used to be cut without a word. No signature changed.
    // `1.5.0` (Issue #2341) ADDS the method `eraseRecipient`. No signature changed.
    // `1.6.0` (Issue #2342) ADDS the optional input `attachment` and the
    // refusals `ATTACHMENT_INVALID` and `ATTACHMENT_NOT_SUPPORTED`. Issue #2254
    // keeps `1.6.0`: `TEMPLATE_NOT_APPROVED` and `TEXT_TOO_LONG` now also answer a
    // one-time code through Meta, and a message can end with the failure code
    // `authentication_code_invalid`. No type changed.
    // `1.7.0` (Issue #2347) ADDS the recipient kind `user_id`, the refusal
    // `RECIPIENT_NOT_SUPPORTED`, and `userId` in place of `phone` for
    // `eraseRecipient`.
    // `1.8.0` (Issue #2359) ADDS the methods `requestInboundMedia` and
    // `getInboundMediaStatus`, and a count in the answer of `eraseRecipient`.
    whatsapp_delivery: "1.8.0",
    // channel_account is provided by the base `channel_accounts` module (Issue
    // #1141, ADR-0148 capability C1) and consumed, optionally, by
    // `whatsapp_delivery`. `1.0.0` was the first assigned number. `1.1.0` ADDS
    // (Issue #1142, ADR-0148 section 7) the refusal reason
    // `RISK_ACKNOWLEDGEMENT_REQUIRED`, and (Issue #1145, ADR-0157) two exported
    // ports, `ChannelPublisherPort` and `ChannelPublisherCredentialPort`, for
    // `social_publishing`. All are additive: no signature changed (a MINOR bump),
    // a 1.0.0 implementer or fake still compiles, and a consumer that switches
    // exhaustively over the reasons must add the member. `1.2.0` (Issue #1160,
    // ADR-0151 section 2) ADDS two more exported ports, `ChannelEmailSenderPort`
    // and `ChannelEmailCredentialPort`, and the refusal `NOT_AN_EMAIL_SENDER`
    // (on the email result type only), for `email`'s tenant-owned Mailketing
    // senders. Additive again: no signature changed. `1.3.0` (Issue #1146)
    // ADDS the exported `ChannelPublisherHealthPort` (the social dispatcher
    // reports a credential the provider refused, which degrades the account).
    // Additive: a new interface, no signature changed. `1.4.0` (Issue #1143,
    // integrated after 1.3.0 landed) ADDS the refusal reason
    // `CONTAINER_BINDING_INVALID`, the OPTIONAL `containerAccountId`/
    // `containerExternalId` of a resolved sender (a Meta number's WABA), and the
    // exported `ChannelWebhookVerifierPort` (signed Meta webhooks). Additive:
    // no signature changed. `1.5.0` (Issue #1157) ADDS the exported
    // `ChannelPublisherVerificationPort` and
    // `ChannelPublisherVerificationCredentialPort` (a Telegram channel's
    // administrator rights are verified before it can publish). Additive: new
    // interfaces, no signature changed. `1.6.0` (Issue #2323) ADDS the exported
    // `ChannelWebhookTokenPort` (is the token of a Meta webhook good, asked
    // before a large body is read). Additive: a new interface, no signature
    // changed. `1.7.0` (Issue #2333) ADDS the exported
    // `ChannelReplyCredentialPort` (the access token of an account that may
    // reply, for the role `awcms_channel_reply`). Additive. `1.8.0` (Issue
    // #2332) ADDS the exported `ChannelAppWebhookPort` (webhooks signed with the
    // secret of a provider app: Facebook Page, Instagram, TikTok). Additive.
    // `1.9.0` (Issue #2358): the reply credential port also names the token it
    // handed out and what it may answer, and ADDS
    // `reportReplyCredentialRejected` (the provider refused that token).
    // Additive for a caller; no fake or second implementation exists.
    channel_account: "1.9.0",
    // social_publishing is provided by the base `social_publishing` module
    // (Issue #1145, ADR-0157), port `_shared/ports/social-publishing-port.ts`,
    // which `blog_content` already consumed (optional) while the provider was a
    // no-op. First assigned number: the port is unchanged from the day it was
    // declared (#643), what changed is that a base module now provides it.
    social_publishing: "1.0.0",
    // article_publication_status is provided by `blog_content` (Issue #1145,
    // residual L8 of ADR-0157), port
    // `_shared/ports/article-publication-status-port.ts`, consumed (optional) by
    // `social_publishing`'s dispatcher: "is this article still published
    // publicly?" asked just before a provider call. First assigned number.
    article_publication_status: "1.0.0",
    // crm_lead is provided by the base `crm_leads` module (Issue #1166,
    // ADR-0153 section 6), port `_shared/ports/crm-lead-port.ts`: read a lead's
    // state, confirm or reverse a conversion, opaque ids only. No in-repo
    // consumer: the customer authority is downstream. First assigned number.
    // 1.1.0 (Issue #1485 O2, ADR-0187): ADDS `listLeadIdsLinkedToContact`
    // (read-only, ids only); consumed by `crm_follow_up`'s contact-stop adapter.
    // 1.2.0 (Issue #1485 O2, ADR-0187 slice S3) ADDS `listActiveContactLinks`
    // (one read-only keyset page of the active links), so the consent sweep of
    // `crm_follow_up` reads no lead table itself.
    // 1.3.0 (Issue #2336, ADR-0153 addendum of 26 December 2026) ADDS
    // `resolveContactDestination`: the one answer of this port that carries a
    // contact value, for a product module that sends a message.
    // 1.4.0 (Issue #2337, ADR-0159 addendum of 26 December 2026) ADDS
    // `listErasedLeadIds` (read-only, ids only), so that `crm_follow_up` can
    // empty its own free text about a lead whose data was erased.
    // 1.5.0 (Issue #2338, ADR-0189 amendment of 26 December 2026) ADDS
    // `recordRelationshipEnd` and `identityErasedAt` in the lead state.
    // 1.6.0 (Issue #2378, ADR-0153 addendum of 27 December 2026) ADDS
    // `listLeadsNearingErasure`: for the one job of a product module that tells
    // people before their data is erased, it carries a contact value too.
    // 1.7.0 (Issue #2378) ADDS `listIdentityErasedLeadIds` (read-only, ids only,
    // background role), for the notice after the erasure of a former customer.
    crm_lead: "1.7.0",
    // lead_consent_reference is provided by the base `crm_leads` module (Issue
    // #1676, ADR-0153 N3, owner decision of 6 December 2026), port
    // `_shared/ports/lead-consent-reference-port.ts`: the consent authority
    // stores an OPAQUE consent reference on a lead (never a consent status) and
    // `crm_leads` publishes `lead.consent_changed`. No in-repo consumer: the
    // consent authority is downstream (ADR-0148 section 2.5). First assigned
    // number.
    lead_consent_reference: "1.0.0",
    // crm_follow_up_stop is provided by `crm_follow_up` (Issue #1485 O2,
    // ADR-0187), port `_shared/ports/crm-follow-up-stop-port.ts`: a producer
    // that knows a channel account and an opaque contact tells follow-up the
    // contact replied. The first producer is the omnichannel inbox, through an
    // EVENT (it is a System module, ADR-0013), so no module consumes it
    // directly yet. First assigned number. 1.1.0 (Issue #1485 O2, ADR-0187
    // slice S3) ADDS the request kinds `consent_withdrawn` and `sender_blocked`
    // (additive: a caller that sends `reply_received` is unchanged). 1.2.0
    // (Issue #2325) ADDS the optional `producerModule`, which the audit row of
    // the stop names as its source.
    crm_follow_up_stop: "1.2.0",
    // consent_state is provided by `telegram_engagement` (Issue #1485 O2, ADR-0187
    // slice S3, audit of #1904 MEDIUM-A), port `_shared/ports/consent-state-port.ts`:
    // the CURRENT opt-out state of a contact, read from the consent ledger (never
    // the event log). Consumed by `crm_follow_up`'s hold and stop predicate, in SQL
    // (`awcms_telegram_engagement_contact_opted_out`, sql/972). First assigned
    // number. The same SQL signature is what another module registers for its
    // own ledger (Issue #2325, sql/1020); that needs no second provider.
    consent_state: "1.0.0",
    // profile_entity_link is provided by `profile_identity` (Issue #1678,
    // ADR-0153 section 5 and N2, owner decision O6), port
    // `_shared/ports/profile-entity-link-port.ts`: the one door through which a
    // module links one of its own records to a canonical profile (method,
    // provenance, who, when), consumed by `crm_leads` for the optional lead
    // link. First assigned number.
    profile_entity_link: "1.0.0",
    // website_source is provided by `website_engagement` (Issue #1943), port
    // `_shared/ports/website-source-port.ts`: whether a website source exists for
    // a tenant (not deleted, not revoked), a boolean out. Consumed by
    // `crm_leads`' intake-rule writer. First assigned number.
    website_source: "1.0.0",
    // website_submission is provided by `website_engagement` (Issue #2340), port
    // `_shared/ports/website-submission-port.ts`: withdraw one submission without
    // a person, and the ids of the submissions that carry one of a contact's
    // values. No consumer in this repository. First assigned number.
    website_submission: "1.0.0",
    // telegram_bot_source is provided by `telegram_engagement` (Issue #1674), port
    // `_shared/ports/telegram-bot-source-port.ts`: whether a channel account is a
    // customer Telegram bot of a tenant (an `active` endpoint, an account neither deleted, disabled nor revoked), a boolean
    // out. Consumed by `crm_leads`' intake-rule writer. First assigned number.
    telegram_bot_source: "1.0.0"
  });
