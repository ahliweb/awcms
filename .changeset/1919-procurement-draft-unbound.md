---
"awcms": patch
---

fix(procurement): a draft document is born unbound from any workflow instance (Issue #1919, found by the independent audit of #1917). The insert guard of `sql/715` refuses a new `awcms_procurement_documents` row that carries an `approval_instance_id`, or an `approval_status` other than `not_required`, for every role (SQLSTATE 23514, `PROCUREMENT_APPROVAL_BAD_WORKFLOW`). Before, a runtime session could pin any workflow instance of its tenant to a draft it never submitted and keep that instance out of every purge (ADR-0185) for good. The instance is still bound at `draft -> submitted`, the one transition `sql/300` validates; the application never set either column on insert, so no request changes. No API, event or UI change.
