---
"awcms": patch
---

feat(crm_leads): `POST /leads/{id}/anonymize` asks a person who has an MFA factor for a fresh step-up (Issue #1761, ADR-0058, ADR-0141 section 4). Conditional: `403 STEP_UP_REQUIRED` for an enrolled person whose session is not freshly stepped up; a person with no factor is not locked out (no unconditional `requireStepUp`). Decided before the lead id is looked up and before the idempotent runner, so a stale session cannot tell a lead it may reach from one it may not, and a replayed `Idempotency-Key` never returns a stored success to a stale session. The erasure screen shows an inline authenticator-code field and retries with the same key. Requiring an ENROLLED factor stays an owner decision (the permission is shared with the soft delete).
