---
"awcms": patch
---

security(crm_leads): scope follow-ups of the #1814 audit (Issue #1820). `MAX_COVERED_PIPELINES` drops from 200 to 25 and the ALLOW rows of a confined list's candidate probes are no longer written to the decision log (`recordDecision: false`, a deny is still logged), which cuts the worst-case cost of a confined list about 8x (measured in `crm-leads-scope-query-budget`; memoising the caller's scope facts in the chokepoint is left to its own ADR). `POST /leads` with a named owner now applies the `assign` eligibility rule at the pipeline's scope (the same `422 OWNER_NOT_FOUND`). `GET /leads?includeDeleted=true` decides the caller's scope with the key that opened it (`leads.restore`, else `leads.delete`) instead of `leads.read`. The behaviour of an ABAC deny with `resourceType: crm_lead` (confined callers only) is documented and pinned. The `crm_leads.lead.*` events across scopes (L6) stay open for #1813.
