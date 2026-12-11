---
"awcms": patch
---

fix(auth): public auth routes and `resolveAuthInputs` now answer `400 TENANT_REQUIRED` for a tenant header, cookie, or `?tenantId=` that is not a UUID, before any tenant transaction opens. `assertUuid` no longer includes the offending value in its error message. Adds `normalizeTenantId` to `tenant-context`.
