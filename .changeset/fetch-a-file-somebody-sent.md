---
"awcms": minor
---

feat(whatsapp_delivery): `bun run whatsapp:media:fetch` fetches the files people sent that a module of the app asked for, checks host, size, hash and type, and hands each one to that module (Issue #2359). Off by default. Operators who want it: schedule the job, allow outbound access to `lookaside.fbsbx.com`, set `WHATSAPP_MEDIA_FETCH_ENABLED=true`, and try one real file first. New queue-health value `whatsapp_media`.
