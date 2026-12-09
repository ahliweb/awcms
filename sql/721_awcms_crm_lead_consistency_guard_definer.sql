-- crm_leads -- the deferred "converted iff a live conversion" guard of a lead
-- runs as its OWN narrow role (Issue #1674 audit follow-up, forward-only; `sql/344`
-- is applied and is NOT edited).
--
-- ## Why
--
-- `awcms_crm_leads_conversion_consistency` is a DEFERRED constraint trigger: it
-- fires at COMMIT, in the role of the session that commits. A lead made by the
-- website intake function (sql/720) is committed by `awcms_worker`, which by design
-- reads nothing of the lead tables, so the guard failed with `permission denied`.
-- The first answer (toggling the constraint to IMMEDIATE inside the intake
-- function) changed the constraint mode for the rest of the CALLER's transaction.
-- This is the cleaner one: the guard function is SECURITY DEFINER, owned by a
-- NOLOGIN, memberless, NOBYPASSRLS role whose only privileges are the column
-- SELECTs its body reads, so it runs the same check whoever commits, and the
-- check is REAL (the lead is visible to this role). RLS still applies to the
-- role (the tenant is the transaction's, `app.current_tenant_id`).
--
-- The body is `sql/344`'s, unchanged; only `SECURITY DEFINER` and the owner are new.
-- No other migration is touched: `sql/981`'s retention sweep is already applied and
-- is not edited (its writes reach the same trigger; it works today because its
-- caller reads the lead columns, and it keeps working with a definer guard).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_consistency'
  ) THEN
    CREATE ROLE awcms_crm_lead_consistency
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_consistency;
GRANT SELECT (tenant_id, id, stage_category, external_customer_ref)
  ON awcms_crm_leads TO awcms_crm_lead_consistency;
GRANT SELECT (tenant_id, lead_id, reversed_at)
  ON awcms_crm_lead_conversions TO awcms_crm_lead_consistency;

CREATE OR REPLACE FUNCTION awcms_crm_leads_conversion_consistency_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  target_lead uuid;
  lead_category text;
  lead_customer_ref text;
  has_live_conversion boolean;
BEGIN
  IF TG_TABLE_NAME = 'awcms_crm_leads' THEN
    target_lead := NEW.id;
  ELSE
    target_lead := NEW.lead_id;
  END IF;

  SELECT stage_category, external_customer_ref
    INTO lead_category, lead_customer_ref
  FROM awcms_crm_leads
  WHERE tenant_id = NEW.tenant_id AND id = target_lead;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  has_live_conversion := EXISTS (
    SELECT 1
    FROM awcms_crm_lead_conversions
    WHERE tenant_id = NEW.tenant_id
      AND lead_id = target_lead
      AND reversed_at IS NULL
  );

  IF (lead_category = 'converted') IS DISTINCT FROM has_live_conversion THEN
    RAISE EXCEPTION 'a lead is in a converted stage if and only if it has a live conversion record'
      USING ERRCODE = '23514';
  END IF;

  IF lead_customer_ref IS NOT NULL AND NOT has_live_conversion THEN
    RAISE EXCEPTION 'a lead carries an external customer reference only while it has a live conversion'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_leads_conversion_consistency_guard() FROM PUBLIC;
ALTER FUNCTION awcms_crm_leads_conversion_consistency_guard()
  OWNER TO awcms_crm_lead_consistency;
