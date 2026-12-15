---
"awcms": minor
---

fix(procurement): the document reconciliation (`GET /api/v1/procurement/documents/reconciliation`) is bounded by finalisation date instead of scanning the whole tenant history (Issue #1989). Optional `from`/`to` (`YYYY-MM-DD`, UTC, inclusive) default to the last 31 days and may span at most 92 days; a wider, inverted or malformed range is a `400 VALIDATION_ERROR`. `documentId` alone stays an unbounded single-document lookup. The response gains `range`. New partial index `sql/201_awcms_procurement_documents_finalised_idx.sql`. The "broken first" ordering and the definition of "broken" are unchanged. Behaviour change: a call without parameters no longer covers documents finalised more than 31 days ago.
