---
"awcms": patch
---

security(retention): the manual purge endpoints refuse a legal-held resource (Issue #2107). `POST /api/v1/blog/posts/{id}/purge`, `.../blog/pages/{id}/purge`, `.../blog/institutions/{id}/purge` and `.../media/objects/{id}/purge` now consult the legal-hold guard in the same transaction as the delete, after the tenant's shared retention lock (Issue #1938), so a hold committed concurrently is honored. An active hold answers `409 LEGAL_HOLD_ACTIVE`: nothing is deleted, the refusal is audited at `warning` without personal data or content, and it is not stored for idempotent replay (the same key purges once the hold is released). Posts and pages have no registered lifecycle descriptor yet, so only a tenant-wide hold protects them; institutions and media objects also honor a hold scoped to their descriptor. OpenAPI documents the new 409; docs (en/id) describe the behavior. The workflow purge eligibility function (`sql/759`) is handled separately.
