-- crm_leads / data_lifecycle -- the count-only dry-run read of the lead
-- descriptor (Issue #1682, ADR-0189; the pattern of `sql/303`, Issue #1042).
--
-- `crm_leads.leads` is a `delegated` descriptor (the sweep of `sql/981` owns
-- every mutation). `data-lifecycle:archive-purge` records a backlog snapshot for
-- every delegated descriptor, which must not SELECT the lead table as
-- `awcms_worker` (it holds no privilege on it, on purpose). The planner calls
-- this function instead: one integer, never a row.
--
-- The count answers the GENERIC question the planner asks ("how many rows of
-- this table are older than the cutoff on the descriptor's cursor column"); it
-- is NOT the number the sweep would erase (that is
-- `awcms_crm_lead_retention_due`, whose windows differ by class). The owner role
-- is separate from the sweep's (`awcms_crm_lead_retainer`) on purpose: the
-- sweep's role sees only leads past their window, this one counts all of them,
-- and neither can do the other's job. Column-level SELECT on two columns only.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_leads_lifecycle_counter') THEN
    CREATE ROLE awcms_crm_leads_lifecycle_counter NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_crm_leads_lifecycle_counter NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_crm_leads_lifecycle_counter;
GRANT SELECT (tenant_id, stage_entered_at) ON awcms_crm_leads TO awcms_crm_leads_lifecycle_counter;

CREATE OR REPLACE FUNCTION awcms_crm_leads_lifecycle_eligible_count(
  p_table text,
  p_tenant_id uuid,
  p_cutoff timestamptz
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_count integer;
BEGIN
  IF p_table = 'awcms_crm_leads' THEN
    SELECT count(*)::integer INTO v_count FROM awcms_crm_leads AS x
    WHERE x.tenant_id = p_tenant_id AND x.stage_entered_at < p_cutoff;
  ELSE
    RAISE EXCEPTION 'awcms_crm_leads_lifecycle_eligible_count: table is not one of this module''s lifecycle descriptors'
      USING ERRCODE = '22023';
  END IF;
  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION awcms_crm_leads_lifecycle_eligible_count(text, uuid, timestamptz) IS
  '#1682 (pattern of #1042). Count-only retention-backlog read for the crm_leads lifecycle descriptor: how many leads of the tenant entered their current stage before the cutoff. Returns one integer, never a row. Tenant scoping relies on the caller''s own app.current_tenant_id (RLS FORCE with a NOBYPASSRLS owner) plus p_tenant_id. The owner role holds column-level SELECT on (tenant_id, stage_entered_at) only. EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_crm_leads_lifecycle_eligible_count(text, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_leads_lifecycle_eligible_count(text, uuid, timestamptz) TO awcms_worker;
ALTER FUNCTION awcms_crm_leads_lifecycle_eligible_count(text, uuid, timestamptz) OWNER TO awcms_crm_leads_lifecycle_counter;
