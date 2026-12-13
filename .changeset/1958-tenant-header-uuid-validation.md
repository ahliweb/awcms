---
"awcms": patch
---

fix(auth): public auth routes and `resolveAuthInputs` now answer `400 TENANT_REQUIRED` for a tenant header, cookie, or `?tenantId=` that is not a UUID, before any tenant transaction opens. `assertUuid` no longer includes the offending value in its error message. The sync routes (`push`, `pull`, `status`, `objects`, `objects/status`) and `POST /api/v1/blog/posts/{id}/submit-review` apply the same check. Adds `normalizeTenantId` to `tenant-context`.
