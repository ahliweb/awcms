---
"awcms": patch
---

fix(crm_leads): `POST /api/v1/crm-leads/pipelines` refuses a caller confined to a business scope (ADR-0181) when the request creates a tenant-wide pipeline or a pipeline of a scope the caller does not cover, with the uniform `403 ACCESS_DENIED` and before the scope is resolved or the idempotent runner runs. Tenant-wide callers are unchanged. Closes #2153.
