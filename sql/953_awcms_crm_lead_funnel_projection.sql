-- crm_leads -- the funnel reporting projection with a definition version and
-- business-zone day buckets (Issue #1681, ADR-0153 section 4 and L10, test T-R1;
-- ADR-0194 records the decisions).
--
-- ## What it is
--
-- An aggregate of the append-only `awcms_crm_lead_transitions` table: one row
-- per (tenant, pipeline, pipeline revision, business-zone day, transition kind,
-- target category, definition version) holding a count. The count is therefore
-- "transitions of this kind into this category on this day, under this
-- definition". `created` counts leads born, `converted` counts conversions, and
-- the per-category counts are the funnel. No lead id, no person, no reason text
-- and no actor is ever copied here.
--
-- ## The day bucket
--
-- `bucket_day` is the date of `occurred_at` in the IANA zone of the pipeline
-- (`awcms_crm_pipelines.time_zone`, immutable once the pipeline exists), so a
-- report reads the same whatever zone the viewer is in. A pipeline whose stored
-- zone name PostgreSQL does not know is bucketed in UTC rather than failing the
-- whole refresh. The holiday bucket of T-R1 is NOT built (owner decision of 16
-- December 2026: no holiday calendar source exists yet).
--
-- ## The definition version
--
-- `definition_version` is an integer constant in the application
-- (`CRM_LEAD_FUNNEL_DEFINITION_VERSION`), stamped on every row and every
-- response. Raising it means a FULL REBUILD under the new version: the refresh
-- function sees that the tenant's state row carries another version, deletes
-- every projection row of the tenant (the old version included, in the same
-- transaction) and recomputes from the transitions. No row of an older version
-- survives a rebuild and none is ever served.
--
-- ## Who writes it
--
-- ONLY `awcms_crm_lead_funnel_refresh`, a SECURITY DEFINER function owned by the
-- NOLOGIN, memberless, NOBYPASSRLS role `awcms_crm_lead_funnel_builder`.
-- `awcms_worker` holds EXECUTE on it and no privilege on any of the three
-- tables; `awcms_app` holds SELECT on the two projection tables and nothing
-- else. The owner role reads seven columns of the transition table and three of
-- the pipeline table (no lead id, no reason, no actor) and writes only the two
-- projection tables. The function refuses any tenant but the transaction's own.
--
-- ## Incremental refresh and rebuild
--
-- A refresh re-counts every bucket that a transition RECORDED after the
-- watermark (minus a one hour overlap, so a transaction that committed late is
-- still seen) falls in, from the transition table itself, and overwrites those
-- rows: it never adds a delta, so a re-run or an overlap cannot double count.
-- A rebuild deletes the tenant's rows and recomputes everything. Both give the
-- same figures (the rebuild-parity test proves it).

INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_leads', 'reports', 'read',
   'Read the lead funnel report: transition counts per day, pipeline revision, kind and target category, with the definition version (aggregates only; a caller confined by business scope sees only the pipelines it covers)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The refresh asks the transition table for "everything recorded after the
-- watermark" and for the newest recorded instant of a tenant.
CREATE INDEX IF NOT EXISTS awcms_crm_lead_transitions_recorded_idx
  ON awcms_crm_lead_transitions (tenant_id, recorded_at);

-- The recount of one day bucket of one pipeline: a range of `occurred_at` with
-- the three columns it groups by carried in the index (the funnel index of
-- sql/342 has `to_category` between the pipeline and the instant, so a day is
-- not one contiguous range there).
CREATE INDEX IF NOT EXISTS awcms_crm_lead_transitions_bucket_idx
  ON awcms_crm_lead_transitions (tenant_id, pipeline_id, occurred_at)
  INCLUDE (revision_id, kind, to_category);

CREATE TABLE IF NOT EXISTS awcms_crm_lead_funnel_daily (
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  pipeline_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  bucket_day date NOT NULL,
  kind text NOT NULL,
  to_category text NOT NULL,
  definition_version integer NOT NULL,
  transitions bigint NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_crm_lead_funnel_daily_pkey
    PRIMARY KEY (tenant_id, pipeline_id, revision_id, bucket_day, kind,
                 to_category, definition_version),
  CONSTRAINT awcms_crm_lead_funnel_daily_pipeline_fk
    FOREIGN KEY (tenant_id, pipeline_id)
    REFERENCES awcms_crm_pipelines (tenant_id, id),
  CONSTRAINT awcms_crm_lead_funnel_daily_revision_fk
    FOREIGN KEY (tenant_id, pipeline_id, revision_id)
    REFERENCES awcms_crm_pipeline_revisions (tenant_id, pipeline_id, id),
  CONSTRAINT awcms_crm_lead_funnel_daily_kind_check
    CHECK (kind IN (
      'created', 'moved', 'stage_migrated', 'converted',
      'conversion_reversed', 'merged_away', 'merge_reverted')),
  CONSTRAINT awcms_crm_lead_funnel_daily_category_check
    CHECK (to_category IN (
      'new', 'working', 'qualified', 'converted', 'lost', 'disqualified')),
  CONSTRAINT awcms_crm_lead_funnel_daily_version_check
    CHECK (definition_version BETWEEN 1 AND 32767),
  CONSTRAINT awcms_crm_lead_funnel_daily_count_check CHECK (transitions >= 1)
);

-- The read path: a pipeline set and a day window, newest first.
CREATE INDEX IF NOT EXISTS awcms_crm_lead_funnel_daily_read_idx
  ON awcms_crm_lead_funnel_daily (tenant_id, definition_version, pipeline_id, bucket_day DESC);

CREATE TABLE IF NOT EXISTS awcms_crm_lead_funnel_state (
  tenant_id uuid PRIMARY KEY REFERENCES awcms_tenants (id),
  definition_version integer NOT NULL,
  -- The newest `recorded_at` the last refresh saw; NULL while the tenant has no
  -- transition (the next refresh is then a rebuild, which is free).
  watermark timestamptz,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  rebuilt_at timestamptz,
  CONSTRAINT awcms_crm_lead_funnel_state_version_check
    CHECK (definition_version BETWEEN 1 AND 32767)
);

ALTER TABLE awcms_crm_lead_funnel_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_funnel_daily FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_funnel_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_funnel_state FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_lead_funnel_daily_tenant_isolation
  ON awcms_crm_lead_funnel_daily
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

CREATE POLICY awcms_crm_lead_funnel_state_tenant_isolation
  ON awcms_crm_lead_funnel_state
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- sql/019's default privileges gave awcms_app all four: the request role only
-- READS a projection it must never be able to write.
REVOKE INSERT, UPDATE, DELETE ON awcms_crm_lead_funnel_daily FROM awcms_app;
REVOKE INSERT, UPDATE, DELETE ON awcms_crm_lead_funnel_state FROM awcms_app;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_funnel_builder') THEN
    CREATE ROLE awcms_crm_lead_funnel_builder NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_crm_lead_funnel_builder NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_funnel_builder;
GRANT SELECT (tenant_id, pipeline_id, revision_id, kind, to_category, occurred_at, recorded_at)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_funnel_builder;
GRANT SELECT (id, tenant_id, time_zone)
  ON awcms_crm_pipelines TO awcms_crm_lead_funnel_builder;
-- Column-scoped on the projection tables as well; the one table-level privilege
-- is DELETE on the daily table (a rebuild deletes the tenant's rows, and
-- PostgreSQL has no column-level DELETE). `security:readiness` pins exactly this.
GRANT SELECT (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category,
              definition_version, transitions, refreshed_at)
  ON awcms_crm_lead_funnel_daily TO awcms_crm_lead_funnel_builder;
GRANT INSERT (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category,
              definition_version, transitions)
  ON awcms_crm_lead_funnel_daily TO awcms_crm_lead_funnel_builder;
GRANT UPDATE (transitions, refreshed_at)
  ON awcms_crm_lead_funnel_daily TO awcms_crm_lead_funnel_builder;
GRANT DELETE ON awcms_crm_lead_funnel_daily TO awcms_crm_lead_funnel_builder;
GRANT SELECT (tenant_id, definition_version, watermark, refreshed_at, rebuilt_at)
  ON awcms_crm_lead_funnel_state TO awcms_crm_lead_funnel_builder;
GRANT INSERT (tenant_id, definition_version, watermark, refreshed_at, rebuilt_at)
  ON awcms_crm_lead_funnel_state TO awcms_crm_lead_funnel_builder;
GRANT UPDATE (definition_version, watermark, refreshed_at, rebuilt_at)
  ON awcms_crm_lead_funnel_state TO awcms_crm_lead_funnel_builder;

CREATE OR REPLACE FUNCTION awcms_crm_lead_funnel_refresh(
  p_tenant_id uuid,
  p_definition_version integer,
  p_rebuild boolean DEFAULT false
)
RETURNS TABLE (mode text, buckets integer, watermark timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_found boolean;
  v_state_version integer;
  v_old_watermark timestamptz;
  v_mode text;
  v_since timestamptz;
  v_buckets integer;
  v_watermark timestamptz;
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not a
  -- quiet refresh of somebody else's projection.
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'the funnel projection is refreshed only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_definition_version IS NULL OR p_definition_version < 1 OR p_definition_version > 32767 THEN
    RAISE EXCEPTION 'the definition version must be between 1 and 32767'
      USING ERRCODE = '22023';
  END IF;

  -- One refresh of a tenant at a time (a second caller waits, then sees the
  -- first one's state and does the small incremental pass).
  PERFORM pg_advisory_xact_lock(hashtextextended('crm_leads:funnel:' || p_tenant_id::text, 0));

  SELECT true, s.definition_version, s.watermark
    INTO v_found, v_state_version, v_old_watermark
    FROM awcms_crm_lead_funnel_state s
   WHERE s.tenant_id = p_tenant_id;

  IF p_rebuild
     OR v_found IS NOT TRUE
     OR v_state_version <> p_definition_version
     OR v_old_watermark IS NULL THEN
    v_mode := 'rebuild';
    v_since := NULL;
  ELSE
    v_mode := 'incremental';
    -- A transaction that began before the watermark and committed after the
    -- last pass carries an older `recorded_at`; the overlap catches it.
    v_since := v_old_watermark - interval '1 hour';
  END IF;

  IF v_mode = 'rebuild' THEN
    -- Every row of the tenant goes, whatever its version: nothing of an older
    -- definition outlives a rebuild.
    DELETE FROM awcms_crm_lead_funnel_daily WHERE tenant_id = p_tenant_id;

    WITH zones AS MATERIALIZED (
      SELECT p.id,
             CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = p.time_zone)
                  THEN p.time_zone ELSE 'UTC' END AS tz
        FROM awcms_crm_pipelines p
       WHERE p.tenant_id = p_tenant_id
    )
    INSERT INTO awcms_crm_lead_funnel_daily
      (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category,
       definition_version, transitions)
    SELECT p_tenant_id, t.pipeline_id, t.revision_id,
           (t.occurred_at AT TIME ZONE z.tz)::date, t.kind, t.to_category,
           p_definition_version, count(*)
      FROM awcms_crm_lead_transitions t
      JOIN zones z ON z.id = t.pipeline_id
     WHERE t.tenant_id = p_tenant_id
     GROUP BY t.pipeline_id, t.revision_id, (t.occurred_at AT TIME ZONE z.tz)::date,
              t.kind, t.to_category
    ON CONFLICT ON CONSTRAINT awcms_crm_lead_funnel_daily_pkey
    DO UPDATE SET transitions = EXCLUDED.transitions, refreshed_at = now();

    GET DIAGNOSTICS v_buckets = ROW_COUNT;
  ELSE
    WITH zones AS MATERIALIZED (
      SELECT p.id,
             CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = p.time_zone)
                  THEN p.time_zone ELSE 'UTC' END AS tz
        FROM awcms_crm_pipelines p
       WHERE p.tenant_id = p_tenant_id
    ), days AS (
      SELECT DISTINCT t.pipeline_id, t.revision_id,
             (t.occurred_at AT TIME ZONE z.tz)::date AS bucket_day, z.tz
        FROM awcms_crm_lead_transitions t
        JOIN zones z ON z.id = t.pipeline_id
       WHERE t.tenant_id = p_tenant_id AND t.recorded_at > v_since
    ), touched AS MATERIALIZED (
      -- The bounds of each day are computed HERE, so the range read below
      -- compares plain columns: a function of the outer row in an index
      -- qualifier is not leakproof, and under row-level security the planner
      -- then reads the whole table instead of the index.
      SELECT d.pipeline_id, d.revision_id, d.bucket_day,
             (d.bucket_day::timestamp AT TIME ZONE d.tz) AS day_start,
             ((d.bucket_day + 1)::timestamp AT TIME ZONE d.tz) AS day_end
        FROM days d
    )
    INSERT INTO awcms_crm_lead_funnel_daily
      (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category,
       definition_version, transitions)
    SELECT p_tenant_id, d.pipeline_id, d.revision_id, d.bucket_day, c.kind,
           c.to_category, p_definition_version, c.n
      FROM touched d
     CROSS JOIN LATERAL (
       -- One range read per touched bucket (a nested loop by construction, so a
       -- tenant's whole history is never scanned for a handful of new rows).
       SELECT t.kind, t.to_category, count(*) AS n
         FROM awcms_crm_lead_transitions t
        WHERE t.tenant_id = p_tenant_id
          AND t.pipeline_id = d.pipeline_id
          AND t.revision_id = d.revision_id
          AND t.occurred_at >= d.day_start
          AND t.occurred_at < d.day_end
        GROUP BY t.kind, t.to_category
     ) c
    ON CONFLICT ON CONSTRAINT awcms_crm_lead_funnel_daily_pkey
    DO UPDATE SET transitions = EXCLUDED.transitions, refreshed_at = now();

    GET DIAGNOSTICS v_buckets = ROW_COUNT;
  END IF;

  SELECT COALESCE(max(t.recorded_at), v_old_watermark)
    INTO v_watermark
    FROM awcms_crm_lead_transitions t
   WHERE t.tenant_id = p_tenant_id;

  INSERT INTO awcms_crm_lead_funnel_state
    (tenant_id, definition_version, watermark, refreshed_at, rebuilt_at)
  VALUES (p_tenant_id, p_definition_version, v_watermark, now(),
          CASE WHEN v_mode = 'rebuild' THEN now() END)
  ON CONFLICT (tenant_id) DO UPDATE
    SET definition_version = EXCLUDED.definition_version,
        watermark = EXCLUDED.watermark,
        refreshed_at = EXCLUDED.refreshed_at,
        rebuilt_at = CASE WHEN v_mode = 'rebuild' THEN now()
                          ELSE awcms_crm_lead_funnel_state.rebuilt_at END;

  RETURN QUERY SELECT v_mode, v_buckets, v_watermark;
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_funnel_refresh(uuid, integer, boolean) IS
  'Issue #1681. Rebuilds or incrementally refreshes the tenant''s lead funnel projection (awcms_crm_lead_funnel_daily) from the append-only transition table: counts per pipeline revision, business-zone day, kind and target category, stamped with the definition version. A rebuild (forced, first run, or a different stored version) deletes every row of the tenant first; an incremental pass overwrites the buckets touched by transitions recorded after the watermark (one hour overlap). Refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_crm_lead_funnel_builder (column SELECT on seven transition columns and three pipeline columns); EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_crm_lead_funnel_refresh(uuid, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_funnel_refresh(uuid, integer, boolean) TO awcms_worker;
ALTER FUNCTION awcms_crm_lead_funnel_refresh(uuid, integer, boolean)
  OWNER TO awcms_crm_lead_funnel_builder;

COMMENT ON TABLE awcms_crm_lead_funnel_daily IS
  'Issue #1681. Aggregate-only funnel projection: transition counts per pipeline revision, business-zone day, kind and target category, with the definition version. Rebuildable from awcms_crm_lead_transitions. No lead, person, reason or actor. Written only by awcms_crm_lead_funnel_refresh.';
COMMENT ON TABLE awcms_crm_lead_funnel_state IS
  'Issue #1681. One row per tenant: the definition version the projection was built under, the refresh watermark and the last rebuild. Written only by awcms_crm_lead_funnel_refresh.';
