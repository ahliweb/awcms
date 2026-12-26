---
"awcms": patch
---

Every per-source rate limit now counts one IPv6 /64 network as one source. Sign-in, setup, website engagement and the WhatsApp webhook already did. The change covers public search, comments, newsletter, analytics collection, the not-found log, the Telegram and Mailketing webhooks, and the OMES worker routes. Stored address hashes and audit rows do not change, and IPv4 addresses are counted as before.

Operators:

- Several clients in one IPv6 /64 now share one allowance, as clients behind one IPv4 address already do. IPv6 counters start again once at the upgrade.
- OMES workers in one /64 share the fixed limits of each route, for example 600 polls and 300 heartbeats a minute. At the default interval of 10 seconds, about 100 workers use the whole poll limit.
- `TELEGRAM_WEBHOOK_RATE_PER_MINUTE` (default 120) now applies to an IPv6 /64, not to a single IPv6 address.
