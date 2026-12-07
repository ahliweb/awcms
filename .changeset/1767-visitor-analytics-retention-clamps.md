---
"awcms": patch
---

fix(visitor_analytics): event and raw-detail retention are held to the session anonymise window (Issue #1767, audit of #1764 MEDIUM-1 and LOW-3). `VISITOR_ANALYTICS_EVENT_RETENTION_DAYS` and `VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS` may not exceed the effective `VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS` (90 by default): a larger value is now refused by `config:validate` with a message naming the bound, and the purge clamps it again, so `EVENT_RETENTION_DAYS=730` no longer keeps IP/user-agent hashes two years and an absurd value no longer makes `make_interval` fail every night for every tenant. Deployments with a value above the bound must lower it. No migration.
