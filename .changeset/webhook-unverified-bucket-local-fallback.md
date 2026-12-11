---
"awcms": patch
---

hardening(rate-limit): the per-address buckets in front of the public Meta WhatsApp webhook (`whatsapp-meta-webhook-unverified:`) and the Telegram webhook (`telegram-webhook-denied:` and `telegram-webhook:`) now count in-process when Redis is configured but unreachable (`onBackendError: "local"`, ADR-0186 §6) instead of allowing every request. `refundSharedRateLimit` gains the same option so a verified Meta delivery returns its unit to the local counter. The default for every other caller, including login, stays fail-open (ADR-0066 §B), and the per-chat and per-tenant buckets are unchanged. Issue #1988.
