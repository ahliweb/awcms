---
"awcms": patch
---

security(crm_leads): the lead CSV export has a request budget (Refs #1675). `GET /api/v1/crm-leads/leads/export` now answers at most 5 requests per 60 seconds for each signed-in person in a tenant; the next one is `429 RATE_LIMITED` with `Retry-After`, reads nothing and writes no audit row. The budget is enforced independently of `ROUTE_RATE_LIMIT_MODE`.
