---
"awcms": patch
---

Refresh the `postgres:18.7` image digest in CI, the backup and restore commands, the production cron line and the load-test compose file. The tag was rebuilt on newer Debian packages with the same PostgreSQL package (no behavior change). A server keeps its current image until an operator deploys the new cron file.
