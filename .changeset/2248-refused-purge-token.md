---
"awcms": patch
---

fix(edge-cache): a refused purge token delays the purges instead of dropping them (Issue #2248). Varnish answers 403 when its `EDGE_CACHE_PURGE_TOKEN` differs from the application's, or when the purge job calls from an address outside `purge_clients`. `bun run edge-cache:purge` took that for a verdict on each key: one run moved the whole queue to `failed`, which nothing sends again, and still exited 0. Now the first 403 (or 401) stops the sends for the rest of the run, for every tenant. Every claimed row goes back to `pending` with no attempt counted, and the job exits 1 with `varnishHalt=auth` in the summary line until the configuration is repaired. Any other 4xx, such as the 400 for a bad key, still parks its row at once. Rows that an earlier version already moved to `failed` stay there.
