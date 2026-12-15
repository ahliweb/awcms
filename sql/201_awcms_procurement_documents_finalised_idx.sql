-- procurement -- index the finalisation timestamp the reconciliation is bounded
-- by (Issue #1989).
--
-- `GET /api/v1/procurement/documents/reconciliation` used to read every
-- finalised/reversed document of the tenant. It now takes a finalisation-date
-- range (default: the last 31 days, at most 92). Without an index on
-- `finalised_at` that predicate could only filter after reading the whole
-- tenant partition of `awcms_procurement_documents`; this partial b-tree lets
-- the planner seek straight to the range.
--
-- Partial on the two statuses the reconciliation reads. A `finalised_at` is only
-- ever set on those statuses (CHECK in sql/174), so the predicate is exact and
-- the index stays free of draft/submitted/cancelled rows. Additive only: no
-- column, constraint or policy changes.
CREATE INDEX IF NOT EXISTS awcms_procurement_documents_finalised_idx
  ON awcms_procurement_documents (tenant_id, finalised_at)
  WHERE status IN ('finalised', 'reversed');
