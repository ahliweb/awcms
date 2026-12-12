---
"awcms": patch
---

docs(db): new RLS policies (migrations `983` and up) write the session setting as `(SELECT current_setting('app.current_tenant_id')::uuid)` so it is evaluated once per statement, not per row (#2003). Adds the `db:rls-policy-wrapper:check` warning for new policies, the rule in the migration standard and the `awcms-new-migration` / `awcms-performance` skills. Existing policies are not rewritten; no runtime behaviour changes.
