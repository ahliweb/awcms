---
"awcms": patch
---

hardening(crm_leads): `POST /api/v1/crm-leads/leads/lookup` applies a per-principal request budget of 60 per minute (Issue #1992). A caller over the budget gets `429 RATE_LIMITED` with `Retry-After`, counted after authorization and before any database work. The bucket key is the authenticated tenant and principal (`auth.context`), never the tenant header, and a Redis outage falls back to the in-process counter rather than to no limit. The budget is a constant (`LOOKUP_RATE_LIMIT`, like the machine intake budget), not an environment variable. The response shape of a successful lookup is unchanged; the contract now declares `429` with `Retry-After` for the operation.
