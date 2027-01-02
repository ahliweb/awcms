---
"awcms": minor
---

`data-lifecycle:archive-purge` now purges three more things: removed SSO providers and removed tenant domains (180 days after removal) and module health checks (90 days). The rows are deleted by `SECURITY DEFINER` functions (`sql/1610`), so `awcms_worker` gets no new table privilege. A provider stays while a linked identity or a sign-in request refers to it, and a domain while a website source lists it.

Operator action (`sql/1610`): pause the purge job, apply the migration, run `data-lifecycle:archive-purge --dry-run`, then resume. The first run deletes everything older than the period. A legal hold keeps removed providers and domains; it cannot keep health checks, which have no tenant, so copy what has to stay (Issue #1397).
