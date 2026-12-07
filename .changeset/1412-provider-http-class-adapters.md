---
"awcms": patch
---

feat(observability): `provider_call_http_class_total` (Issue #1412) now also counts the HTTP status class (`429` / `5xx` / `4xx` / `other`) for the outbound adapters that did not report it yet: Mailketing v1 and v2 (`email-mailketing`), Meta Cloud, Fonnte and StarSender (`whatsapp-delivery`), FCM send and Web Push (`push-delivery`), the social publishing dispatcher's per-request wrapper (`social_publishing`, one place for every adapter) and the telegram engagement transport (`telegram-engagement`). The label set and the closed class enum are unchanged; the `provider` value is always the family literal before the first `:` of the breaker key, so no tenant, device or account id reaches a label. No circuit-breaker, retry or outcome behavior changes. The runbook and metrics reference (en/id) list the new families; the telegram engagement transport gained an injectable `createBotApiTransport` for tests.
