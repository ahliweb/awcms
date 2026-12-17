---
"awcms": patch
---

fix(database): the `503 DATABASE_BUSY` answer for a saturated pool or an open circuit breaker now carries `Cache-Control: no-store` next to its `Retry-After`, so a CDN or shared cache never stores it and replays it to later clients. Issue #2006.
