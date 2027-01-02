// GENERATED FILE -- do not edit by hand.
//
// Produced by `bun run api:session-free:generate` (Issue #1468) from the
// `x-awcms-session-free` operations in openapi/modules/*.openapi.yaml, under
// the central ceiling in scripts/lib/session-free-derive.ts. `bun run
// api:session-free:check` fails when this file is not exactly what the
// fragments produce, so a hand edit (or a stale file) is red.
import type { SessionFreeBodyEndpoint } from "./api-body-auth-boundary";

export const DERIVED_SESSION_FREE_BODY_ENDPOINTS: readonly SessionFreeBodyEndpoint[] =
  [
    {
      method: "POST",
      pattern: "/api/v1/analytics/collect",
      reason:
        "The reader beacon. Rate-limited per IP in the handler; a session would defeat its purpose."
    },
    {
      method: "POST",
      pattern: "/api/v1/comments",
      reason: "A reader posts a comment. Idempotency key required."
    },
    {
      method: "PATCH",
      pattern: "/api/v1/comments/:id",
      reason: "A reader edits their own comment, holding its author token."
    },
    {
      method: "POST",
      pattern: "/api/v1/comments/:id/delete-request",
      reason: "A reader asks for their own comment to be removed."
    },
    {
      method: "POST",
      pattern: "/api/v1/comments/:id/replies",
      reason: "A reader replies. Answers uniformly so it cannot be probed."
    },
    {
      method: "POST",
      pattern: "/api/v1/comments/:id/report",
      reason: "A reader reports a comment. Uniform answer, same reason."
    },
    {
      method: "POST",
      pattern: "/api/v1/comments/subscriptions/confirm",
      reason: "Carries the token of a confirmation mail."
    },
    {
      method: "POST",
      pattern: "/api/v1/comments/subscriptions/unsubscribe",
      reason: "Must work from a mail link, for a reader without an account."
    },
    {
      method: "POST",
      pattern: "/api/v1/email/webhooks/mailketing/:token",
      reason:
        "Mailketing calls it, never a person, and documents no signature: the opaque per-account token in the path only locates the tenant and account, compared in constant time after a per-address bucket and a 32 KiB cap. Every event is quarantined as unauthenticated and changes no state (ADR-0151 section 5 strict); off (EMAIL_WEBHOOK_ENABLED unset) it is a 404."
    },
    {
      method: "POST",
      pattern: "/api/v1/newsletter/confirm",
      reason: "Carries the confirmation token from that email."
    },
    {
      method: "POST",
      pattern: "/api/v1/newsletter/subscribe",
      reason: "A reader subscribes; confirmation is by email."
    },
    {
      method: "POST",
      pattern: "/api/v1/newsletter/unsubscribe",
      reason:
        "Must work from an email link, for someone who may never have had an account."
    },
    {
      method: "POST",
      pattern: "/api/v1/telegram-engagement/webhooks/:callbackToken",
      reason:
        "Telegram's Bot API calls it for one CUSTOMER bot, never a person (ADR-0152 section 4, Issue #1156). The credential is the opaque per-bot callback token in the path (proven against a stored SHA-256; it names the tenant and endpoint, nothing in the body does) plus X-Telegram-Bot-Api-Secret-Token compared in constant time before the body is read; every failure is one generic 401; off (TELEGRAM_ENGAGEMENT_ENABLED unset) it is a 404."
    },
    {
      method: "POST",
      pattern: "/api/v1/telegram/webhook",
      reason:
        "Telegram's Bot API calls it, never a person. The credential is X-Telegram-Bot-Api-Secret-Token, compared in constant time before any body read; off (TELEGRAM_ENABLED unset) it is a 404 (ADR-0140 section 7)."
    },
    {
      method: "POST",
      pattern: "/api/v1/website-engagement/submissions",
      reason:
        "A visitor's browser posts a website contact request, lead or interaction. Authenticated by the per-source token in the body and the verified Origin host (ADR-0155), rate-limited per address and per source, with one uniform refusal before the source is proven."
    },
    {
      method: "POST",
      pattern: "/api/v1/whatsapp/webhooks/meta/:token",
      reason:
        "Meta's WhatsApp Cloud API calls it, never a person (Issue #1143). Two credentials, both compared in constant time: the opaque per-account callback token in the path (tenant and account are resolved from it, never from the payload) and X-Hub-Signature-256, the HMAC-SHA256 of the exact body under that number's app secret. Every refusal is one 401; a per-(tenant, address) bucket answers 429 before any database work; off (WHATSAPP_ENABLED unset) it is a 404."
    }
  ];
