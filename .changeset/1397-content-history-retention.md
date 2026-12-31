---
"awcms": minor
---

The next retention periods of Issue #1397 (`sql/1450`). Soft-deleted content and configuration is purged 180 days after removal, a post keeps its newest 50 revisions, the client secret of a removed SSO provider is cleared at once (also for providers removed earlier), and module health check results go after 90 days (`modules:health-checks:purge`, shipped commented out). Business scope assignment history, tenant status history and event replay history are kept forever. Module contract 4.41.0 adds the `newerRowsAtLeast` condition.

Deploy step: pause `data-lifecycle:archive-purge`, apply the migration, run it with `--dry-run`, place legal holds, then re-enable it. See `docs/awcms/data-lifecycle.md`.
