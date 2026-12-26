---
"awcms": patch
---

Every per-source rate limit now counts one IPv6 /64 network as one source. Until now only the sign-in and setup routes did. The change covers public search, comments, newsletter, analytics collection, the not-found log, the Telegram and Mailketing webhooks, and the OMES worker routes. IPv4 addresses are counted as before, and stored address hashes do not change.

Operators: several clients in the same IPv6 /64 now share one allowance, as clients behind one IPv4 address already do. OMES workers in one /64 share 600 polls and 300 heartbeats a minute.
