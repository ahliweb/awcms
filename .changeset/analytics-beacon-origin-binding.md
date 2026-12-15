---
"awcms": patch
---

hardening(visitor_analytics): the visit-ingest beacon can optionally bind a cross-origin beacon to the tenant its `Origin` belongs to. With the new `VISITOR_ANALYTICS_BEACON_ORIGIN_BINDING=true`, a cross-origin `POST /api/v1/analytics/collect` is recorded only when its `Origin` is an active `awcms_tenant_domains` host of the tenant named by `tenantCode`; otherwise it is answered `202` and nothing is recorded. The variable defaults to `false`, so behaviour is unchanged until an operator opts in. Documented in `docs/awcms/visitor-analytics.md` (en/id), the module README, `.env.example`, and the OpenAPI description.
