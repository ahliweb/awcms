---
"awcms": minor
---

feat(crm_leads): data-subject erasure screen (Issue #1671). New `/admin/crm-leads/{id}/anonymize` over the existing `POST /leads/{id}/anonymize` (endpoint, OpenAPI and permissions unchanged): gated by `crm_leads.leads.delete`, shows only the number of live contact points (never a value, masked form or hash), needs an acknowledgement box and a confirm dialog, sends a stable `Idempotency-Key`, and writes only counts and links to merged leads as text afterwards (the name is not repeated). A soft-deleted lead stays erasable and the tenant switch does not apply. The edit page links to it. No migration, no new permission. Thirteen new msgids plus one plural (en/id); `crm_leads` client asset allowance raised by 1,702 B (measured +1,562 B plus margin).
