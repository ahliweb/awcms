---
"awcms": patch
---

security(data_lifecycle): a legal hold can no longer be deleted or rewritten by `awcms_app` (Issue #1918, found by the independent audit of #1917, a gate for ADR-0185 S5). `sql/710` revokes `DELETE` on `awcms_data_lifecycle_legal_holds` from `awcms_app` (the application only ever inserts a hold and releases it) and adds a `BEFORE UPDATE` trigger, binding every role, that makes the table a state machine: an `active` hold moves only to `released`, changing only the release stamp (`released_at` must equal the database clock) and `updated_at`, so `descriptor_key`, `starts_at`, `ends_at` and the rest of the scope are frozen; a `released` hold is final. `security:readiness` gains `checkLegalHoldIntegrity` (exact trigger pin, exact trigger set, a rolled-back probe as `awcms_app`) and the `awcms_app` grant matrix lists the table as `SELECT, INSERT, UPDATE`. No API, event or UI change.
