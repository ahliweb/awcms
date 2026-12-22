---
"awcms": patch
---

fix(edge-cache): an outage of Varnish costs the purge queue one attempt per run, not all five (Issue #2236). `bun run edge-cache:purge` claims rows until none is pending, and a failed row goes back to pending, so one run claimed the same row until its five attempts were gone. A Varnish that was down for a single run parked every waiting invalidation in `failed`, which nothing sends again, and the pages stayed stale until their TTL ran out. Now the first 5xx answer, timeout or refused connection stops the sends for the rest of the run, for every tenant: the row that was tried goes back with one attempt counted, the claimed rows behind it with none, and the next run sends them. A 4xx answer still parks its row at once, and pruning still runs. The summary line gains `varnishReleased` and `varnishHalt`; the exit code is unchanged.
