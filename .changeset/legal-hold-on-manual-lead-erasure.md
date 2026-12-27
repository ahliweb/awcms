---
"awcms": patch
---

A legal hold now stops the manual erasure of a lead. `POST /api/v1/crm-leads/leads/{id}/anonymize` and `DELETE /api/v1/crm-leads/leads/{id}/notes/{noteId}` answer `409 LEGAL_HOLD_ACTIVE` and erase nothing while a tenant-wide hold, or a hold on `crm_leads` data, is active. The refusal is audited and not stored, so the same `Idempotency-Key` works after the release.
