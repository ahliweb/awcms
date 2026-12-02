🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0180-telegram-channel-publishing-runs-in-the-social-publishing-dispatcher-role-and-verifies-the-bots-admin-rights-before-and-at-delivery.id.md)

# ADR-0180 — Telegram channel publishing runs in the `social_publishing` dispatcher role and verifies the bot's admin rights before a channel can be scheduled and again at delivery

- **Status:** Proposed
- **Date:** 2026-12-02
- **Decision maker:** ahliweb (owner). The owner decided on 2026-12-02 (issue #1157, "Kerjakan, flag OFF") that the connector is built now with its flag OFF, ahead of #1147, and that a security audit is required before merge. This ADR records the design choices that decision left open; it is **Proposed** until the maintainer accepts it, and nothing here switches anything on.
- **Resolves:** the open design points of Issue #1157.
- **Extends:** [ADR-0152](0152-customer-telegram-engagement-is-a-separate-admitted-context-telegram-delivery-stays-staff-only.md) (E3 and TG9: the bot's administrator rights are verified before scheduling and at delivery, and publishing belongs to `social_publishing`), [ADR-0157](0157-social-publishing-is-an-account-scoped-publication-intent-and-per-account-job-module.md) (sections 3 and 6: adapters are plug-ins, the credential reaches the dispatcher only under its own DB role; the condition that a second connector widens that role in its own migration), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md), [ADR-0170](0170-an-external-account-id-is-claimed-by-verification-where-a-connector-can-prove-it-with-a-platform-release-action-for-disputes.md).

## Context

ADR-0152 admitted Telegram channel posting by a bot and put the act of publishing in `social_publishing`, with the bot-side half ("is this bot allowed to post to this destination") as "E3". Its text says `telegram_engagement` "offers `social_publishing` a narrow port". Building it showed three facts:

- The post is sent with the bot's token, and the social dispatcher must decrypt it at delivery whatever else is decided. There is no way to send without a process holding the token.
- `telegram_engagement`'s dispatcher role (`awcms_telegram_engagement_dispatch`) can only see a bot token that has a live webhook endpoint, and its job owns conversations, consent and a customer queue. A publish-only bot has no endpoint.
- The Bot API puts the token in the URL path. Two modules (conversations and publishing) would otherwise carry two builders of that URL.

## Decision

1. **The verification runs in the social dispatcher's job, not in `telegram_engagement`.** `social-publishing:dispatch` verifies each `pending` or `degraded` Telegram channel (`getChat`, `getChatMember`) before its claim pass, outside any transaction, and records ONE closed verdict through a fixed-body SECURITY DEFINER function (`awcms_social_report_telegram_channel_check`, `sql/570`). It is the only job that must hold the bot token for publishing anyway; adding a second decrypting job would widen the set of processes that can read bot tokens for no gain. `telegram_engagement` is unchanged in behaviour: its dispatcher role, policies, tables and permissions are not touched (only its URL builder moved, see 5).
2. **A channel is a child account of its bot.** `channel_accounts` models a Telegram `channel` with `parentKind: "bot"` (ADR-0152 O7, the recommended child-account model). The channel holds no token; it borrows its bot's only while that bot is `connected` and its business scope contains the channel's, enforced at enqueue, at every claim and at decrypt by the same `loadLendingParent` the WhatsApp numbers and Mailketing senders follow. A bot is not a publisher: its kind carries `denied: ["publish"]`, so it can neither be a target nor hold a `publish` capability.
3. **The role `awcms_social_dispatch` is widened, not duplicated** (the ADR-0157 section 6 route). It may now read the accounts of `telegram` and, of the channel secrets, besides the Facebook token, only a `bot_token` that is the own credential of a `connected` bot that is the parent of a live channel in `pending`, `connected` or `degraded` (the rights check is how a channel becomes connected, so it cannot require connected). Its writes stay bounded to the closed vocabulary (Telegram error codes, the provider key, a message-id shape, a post URL only for a public channel and tied to the job's own id, two audit actions about a channel). It writes no account, health or capability row directly. The owner of the new function is `awcms_social_credential_report` (sql/426), whose column grants widen by exactly what the body touches.
4. **Rights are checked at delivery as well.** The adapter reads `getChatMember` before every post and never posts without an administrator holding `can_post_messages === true` (a missing field is a missing right). A loss fails the job `NEEDS_REAUTH`, degrades the account through the existing report function (widened to a Telegram channel) and holds its siblings. A failed READ is reported as `rate_limited`, not `retryable`, because the dispatcher reads a `retryable` after an ambiguous request as an unknown outcome, which would park a post that was never sent.
5. **One Bot API URL builder and parser for the customer-side Telegram code.** `_shared/telegram-bot-api.ts` holds the only URL template and the answer parser; `telegram_engagement` and `social_publishing` both use it. `telegram_delivery` (staff only) keeps its own copy (ADR-0152 TG1). A boundary test holds that the template exists in exactly one file of the customer-side code.
6. **Telegram has no idempotency key**, so `supportsIdempotencyKey` is `false` and every unknown outcome becomes `needs_reconciliation` (the per-target status is `published` = sent, `failed`, `needs_reconciliation` = uncertain).
7. **A flag, off by default.** `SOCIAL_PUBLISHING_TELEGRAM_ENABLED` (needs `SOCIAL_PUBLISHING_ENABLED`). Off: no adapter, no verification, and unless Facebook is on no credential port that decrypts anything.

## Options considered

| Criterion         | **A. Verify and publish in the social dispatcher role (chosen)**       | B. Verify in `telegram_engagement`, publish in social                                 | C. A second role and job for Telegram publishing               |
| ----------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Security          | One decrypting process for publishing; one role to pin and probe       | Two processes hold the bot token; the engagement role must also see publish-only bots | Two pins sets, two logins, the key ring granted to a third job |
| Maintainability   | One job, one queue order, one set of vocabulary                        | A cross-module port for a single call, two migrations                                 | The claim step would have to filter by provider                |
| Blast radius      | A compromised dispatcher reads publishing bot tokens (stated)          | A compromised engagement job reads them too                                           | Smaller per role, larger in total                              |
| Fit with ADR-0152 | Deviates from "narrow port" wording; the invariants (TG9) are all kept | Matches the wording                                                                   | Neutral                                                        |

## Consequences

- **Positive:** a channel is usable only after Telegram confirmed the right; the right is read again at every post; the role gains no direct write; the token has one URL builder and one redaction path.
- **Negative / trade-off:** the bot token of a bot that is also used for conversations is readable by the social dispatcher while that bot authorises a publishing channel. Mitigation a tenant controls: a bot of its own for channel posts.
- **Open (not decided here):** the channel's `(provider, external id)` claim stays on the `registration` basis (ADR-0170); moving it to `verification` needs the canonical id from `getChat` stored first. Groups and any edit or delete of a post are separate scopes.
- **Human sign-off still needed:** maintainer acceptance of this ADR, the security audit of `sql/570`, and evidence from a live bot before the flag is switched on anywhere.
