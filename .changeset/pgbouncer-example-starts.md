---
"awcms": patch
---

The PgBouncer example in `deploy/pgbouncer` now starts. Its container had a read-only root and no writable folder for PgBouncer's unix socket, so it stopped with "failed to create unix socket" and restarted forever. Add `tmpfs: ["/tmp"]` to your own copy if you made one.
