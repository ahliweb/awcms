-- `hr_workforce` -- cache of per-office workforce aggregates for CLOSED, SETTLED
-- ISO weeks (Issue #1990, finding E-PERF-02).
--
-- ## What it caches, and what it must never do
--
-- `GET /api/v1/hr-workforce/workforce-metrics/groups` computed the per-office
-- figures of one closed UTC ISO week on every call: up to 10 000 employments,
-- three statements per 200 of them, folded in JavaScript. The result of a closed
-- week does not change unless the data under it does, so the figures of one
-- (tenant, week) are stored here and served again while the data is the same.
--
-- The cache is VALIDATED, not trusted: every row stores `source_fingerprint`, a
-- digest of the rows the figures were computed from (the attendance events that
-- reach the week, its published shifts, the employments employed in it with
-- their current office), taken BEFORE the figures were computed. A read
-- recomputes the same digest (aggregates only, no row leaves the database) and
-- serves the stored figures only when the two are equal. A late or corrected
-- event, a cancelled shift, a changed office, a hire or termination all change
-- the digest, so a stale aggregate cannot be served; a row that is out of date
-- is replaced by the next read. No trigger and no invalidation hook exists to be
-- forgotten.
--
-- The figures are stored AFTER small-group suppression (a suppressed group holds
-- no number, only `suppressed: true`), so a cache hit cannot return anything the
-- uncached path would have withheld. The route still authorises and audits every
-- request before it reads this table.
--
-- Only weeks that have ended AND settled are ever written (the application checks
-- `week end + 25 hours <= now`); an open or just-closed week is computed live.
--
-- ## Data
--
-- Aggregate figures per office: no person, no employment id, no event. One row
-- per (tenant, week) is replaced in place. `computed_at` is the database clock
-- and the retention cursor: a row older than the retention window is simply
-- deleted (it is recomputed on the next read), by the generic retention engine
-- running as `awcms_worker`.

CREATE TABLE IF NOT EXISTS awcms_hr_workforce_group_aggregates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  -- Monday of the UTC ISO week (the bucket's `from`, as a date).
  week_start date NOT NULL,
  -- Digest of the definition (contract version and thresholds) and of the source
  -- rows. Compared as a whole; never parsed.
  source_fingerprint text NOT NULL,
  -- The per-office figures, already suppressed: an array of group figures.
  groups jsonb NOT NULL,
  -- The database clock; the retention cursor.
  computed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT awcms_hr_workforce_group_aggregates_week_key
    UNIQUE (tenant_id, week_start),
  CONSTRAINT awcms_hr_workforce_group_aggregates_monday_check
    CHECK (extract(isodow FROM week_start) = 1),
  CONSTRAINT awcms_hr_workforce_group_aggregates_fingerprint_check
    CHECK (char_length(source_fingerprint) BETWEEN 1 AND 512),
  CONSTRAINT awcms_hr_workforce_group_aggregates_groups_check
    CHECK (jsonb_typeof(groups) = 'array')
);

-- The retention engine's (tenant, cursor) composite.
CREATE INDEX IF NOT EXISTS awcms_hr_workforce_group_aggregates_retention_idx
  ON awcms_hr_workforce_group_aggregates (tenant_id, computed_at);

ALTER TABLE awcms_hr_workforce_group_aggregates ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_workforce_group_aggregates FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_hr_workforce_group_aggregates_tenant_isolation
  ON awcms_hr_workforce_group_aggregates
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- The request role reads, inserts and replaces; it never deletes (the retention
-- engine does).
REVOKE DELETE, TRUNCATE ON awcms_hr_workforce_group_aggregates FROM awcms_app;

-- The retention engine (`data-lifecycle:archive-purge`, generic hard_delete) runs
-- as awcms_worker: candidate selection and delete, nothing else, and never the
-- figures themselves.
GRANT SELECT (id, tenant_id, computed_at)
  ON awcms_hr_workforce_group_aggregates TO awcms_worker;
GRANT DELETE ON awcms_hr_workforce_group_aggregates TO awcms_worker;

COMMENT ON TABLE awcms_hr_workforce_group_aggregates IS
  'Issue #1990. Validated cache of the per-office workforce aggregates of one closed, settled UTC ISO week: the figures after small-group suppression, plus a fingerprint of the source rows that a read recomputes before serving. Aggregate figures only (no person, no employment id). Replaced in place; purged by the retention engine (it is recomputed on demand).';
