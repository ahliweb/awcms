---
"awcms": minor
---

hardening(server): the standalone server bounds slow and idle connections, and drains on stop at one process too.

- New variables: `APP_HEADERS_TIMEOUT_MS` (default 10000), `APP_REQUEST_TIMEOUT_MS` (default 120000, the time to receive a whole request) and `APP_KEEP_ALIVE_TIMEOUT_MS` (default 5000, as before). A value outside the bounds stops the boot.
- A request that takes longer than 120 s to upload is now answered `408`. Raise `APP_REQUEST_TIMEOUT_MS` (at most 600000) when clients on slow links send large bodies.
- On `SIGTERM` the one-process server now waits for requests in flight, up to `APP_SHUTDOWN_TIMEOUT_MS` (default 30000). Give the orchestrator a longer stop grace period than that; an open event stream holds the stop to the limit.
