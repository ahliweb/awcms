-- crm_leads -- whether the retention sweep erased the name and the contact points
-- of a former customer (Issue #2378; ADR-0153 and ADR-0189 addenda of 27 December
-- 2026).
--
-- ## Why
--
-- A person is told before their data is erased (sql/1080) and once more after it.
-- For an anonymised lead a job sees the second moment in `status`, which it may
-- read (sql/970). A former customer whose name and contact points were erased
-- (`erase_identity`, sql/1008) stays `open`; only `identity_erased_at` says what
-- happened, and `awcms_worker` has no right on it.
--
-- ## The smallest answer
--
-- Yes or no for ONE lead id the caller already has. No list, no value and no
-- date: a job that asks daily knows that the erasure is not older than its last
-- question. A column grant on `identity_erased_at` would have given the time of
-- every erasure to every job.
--
-- ## Yes means that nothing is left
--
-- The marker alone is not enough: staff can enter a name or a contact again after
-- the erasure, and the marker stays. The person would then be told "erased" while
-- the data is there. So the answer is yes only when the sweep would find nothing
-- to erase: no display name and no contact point with `erased_at IS NULL`, revoked
-- ones included, as in `awcms_crm_lead_retention_due` (sql/1008). Change them
-- together. Once the sweep has erased the new data too, the answer is yes again.
--
-- The answer is no as well when the relationship is reported active, when the
-- conversion is reversed, or when the lead is anonymised (its `status` says so
-- then): the trigger of sql/1008 empties the marker. A person for whom that
-- happens before the next question is then told by nobody. Closing that needs a
-- mark that survives, which is not decided.
--
-- ## Two bounds
--
-- As in sql/1080: the function answers for the transaction's tenant alone, and
-- its owner is a role that cannot log in. It sees ONLY leads whose identity was
-- erased and that have no name, so its right on `display_name` never shows one,
-- and of the contact points of those leads only THAT an unerased one exists: it
-- has no right on any value. `security:readiness` pins all of it.
--
-- Additive: no table or row is changed.

-- 1. The owner role.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'awcms_crm_lead_identity_erased_reader'
  ) THEN
    CREATE ROLE awcms_crm_lead_identity_erased_reader
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_identity_erased_reader;
GRANT SELECT (id, tenant_id, identity_erased_at, display_name)
  ON awcms_crm_leads TO awcms_crm_lead_identity_erased_reader;
GRANT SELECT (tenant_id, lead_id, erased_at)
  ON awcms_crm_lead_contact_points TO awcms_crm_lead_identity_erased_reader;

-- 2. The floors. RESTRICTIVE: they narrow what the tenant isolation allows.
CREATE POLICY awcms_crm_leads_identity_erased_reader_floor
  ON awcms_crm_leads AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_identity_erased_reader
  USING (identity_erased_at IS NOT NULL AND display_name IS NULL);

CREATE POLICY awcms_crm_lead_contact_points_identity_erased_reader_floor
  ON awcms_crm_lead_contact_points AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_identity_erased_reader
  USING (erased_at IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_contact_points.tenant_id AND l.id = awcms_crm_lead_contact_points.lead_id));

-- 3. The one way in. READ ONLY.
CREATE FUNCTION awcms_crm_lead_identity_erased(
  p_tenant_id uuid,
  p_lead_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not a "no"
  -- that reads as "nothing was erased".
  IF v_context IS NULL OR p_tenant_id IS NULL
     OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'an erased identity is read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.id = p_lead_id
      AND l.identity_erased_at IS NOT NULL
      AND l.display_name IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM awcms_crm_lead_contact_points c
        WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id
          AND c.erased_at IS NULL
      )
  );
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_identity_erased(uuid, uuid) IS
  'Issue #2378. True when the retention sweep erased the display name and the contact points of this converted lead of the transaction tenant (identity_erased_at is set) and neither is there again: no display name and no contact point with erased_at NULL, the condition of awcms_crm_lead_retention_due; change them together. No date and no value. False for an unknown lead, an anonymised one, and one whose relationship is active again or whose conversion was reversed. Refuses any other tenant. READ ONLY. SECURITY DEFINER owned by awcms_crm_lead_identity_erased_reader; EXECUTE for awcms_worker.';

REVOKE ALL ON FUNCTION awcms_crm_lead_identity_erased(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_identity_erased(uuid, uuid)
  TO awcms_worker;
ALTER FUNCTION awcms_crm_lead_identity_erased(uuid, uuid)
  OWNER TO awcms_crm_lead_identity_erased_reader;
