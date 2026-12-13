---
"awcms": patch
---

fix(reporting): the scheduled export run isolates failures per tenant (Issue #1970). `dispatchDueScheduledExports` no longer stops at the first tenant whose due-export lookup or export throws (a database error or a `503 DATABASE_BUSY`): it records the tenant and the error class only (never the message), keeps exporting the remaining tenants, and returns `status: "partial"` with `tenantsFailed` and `failures`. `bun run reporting:exports:dispatch` reports that status (non-zero exit) and `tenantsFailed` in its telemetry. Export contents are unchanged.
