-- crm_leads -- which leads the retention sweep erases within 96 hours, with one
-- phone destination each, for ONE notice job (Issue #2378, ADR-0153 and ADR-0189
-- addenda of 27 December 2026; owner decisions of the same day). Forward-only;
-- sql/981 and sql/1008 are applied and are NOT edited. The sweep is unchanged.
--
-- ## What it adds
--
-- A module that must tell a person BEFORE their data is erased cannot learn whom
-- to tell: the sweep runs on a schedule, and `awcms_worker` has no right on a
-- contact point. The function below answers, for the transaction's tenant, the
-- leads the sweep will anonymise, and the converted leads whose name and contact
-- points it will erase, within 96 hours. The erasure of free text on a converted
-- lead (`erase_text`) is not announced and not answered.
--
-- It answers the stored CIPHERTEXT of one live phone. The key is not in the
-- database: a caller without `CRM_LEADS_ENCRYPTION_KEYS` learns no number.
--
-- ## What bounds it
--
-- The function is owned by a role of its own, `awcms_crm_lead_notice_reader`
-- (NOLOGIN, no members, column SELECT only, no write). Its RESTRICTIVE policies
-- show it a lead only while the lead is inside the 96 hours and no legal hold
-- covers the leads, and a contact point only of such a lead. A function body
-- that is ever edited to reach further still cannot. The function takes no lead
-- id, so a chosen person cannot be asked for, and the 96 hours are a constant.
--
-- `awcms_crm_lead_retainer` is not reused: its floors show only leads already
-- past the window, and it may write.
--
-- ## By the due date, not by looking 96 hours ahead
--
-- "Due" stays defined by `awcms_crm_lead_retention_due` (sql/1008), which asks
-- `clock <= now() - period`. Here each of its comparisons is turned round to
-- `clock + period <= now() + 96 hours`: every clock gives a fixed date, and a
-- lead is answered while that date is less than 96 hours away or has passed.
-- Asking the sweep's own form 96 hours ahead is NOT the same. Six months before
-- 31 August is 28 February with the hour of the day kept, so on some mornings
-- that form says no about a lead that the sweep can take the same evening.
--
-- The fixed date is never after the first moment at which the sweep can take the
-- lead, and a lead once answered stays answered until it is erased, moves stage
-- or comes under a hold. Whoever changes a condition of the sweep changes the
-- function and the two policies here (`security:readiness` pins all of them; one
-- test compares the texts, another the answers over the ends of months).
--
-- ## Why the time is UTC
--
-- Adding months to a timestamptz depends on the session's time zone, and
-- `awcms_worker` can set its own. All arithmetic here is on UTC wall time, by
-- `AT TIME ZONE INTERVAL '0'`: since PostgreSQL 18 the NAME 'UTC' is looked up in
-- the session's own zone first, so with TimeZone = 'UTC+12' it means twelve hours
-- behind.
--
-- The sweep itself uses the zone of its session. Where that is not UTC it can
-- take a lead before the date answered here, at the end of a month: up to three
-- days before it in a zone behind UTC, at most the zone's offset in one ahead.
-- `security:readiness` warns when a default time zone is not UTC.

-- 1. The owner role.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_notice_reader'
  ) THEN
    CREATE ROLE awcms_crm_lead_notice_reader
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_notice_reader;

-- `display_name` is only tested for NULL (the sweep's own condition) and never
-- answered.
GRANT SELECT (id, tenant_id, status, stage_category, stage_entered_at,
              updated_at, display_name, relationship_ended_at,
              relationship_end_recorded_at)
  ON awcms_crm_leads TO awcms_crm_lead_notice_reader;
GRANT SELECT (id, tenant_id, lead_id, kind, value_encrypted, created_at,
              revoked_at, erased_at)
  ON awcms_crm_lead_contact_points TO awcms_crm_lead_notice_reader;
GRANT SELECT (tenant_id, retention_unconverted_months, retention_closed_months,
              retention_converted_text_days,
              retention_converted_identity_months,
              retention_converted_identity_changed_at)
  ON awcms_crm_leads_settings TO awcms_crm_lead_notice_reader;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_crm_lead_notice_reader;

-- 2. The floors. RESTRICTIVE: they narrow what the tenant isolation allows. The
-- windows carry the clamps of sql/981; the identity period is compared as it is,
-- because a default would turn "off" (NULL) into a number.
--
-- The tenant is the transaction's, not the row's, in every lookup, so each runs
-- once for a statement and not once for a lead. With one lookup a lead, 100,000
-- overdue leads cost five seconds a page.
CREATE POLICY awcms_crm_leads_notice_reader_floor
  ON awcms_crm_leads AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_notice_reader
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND (((status = 'open' OR (status = 'merged' AND updated_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours')) AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid), 12), 12), 1)) <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours') OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid), 6), 6), 1)) <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours'))) OR (status = 'open' AND stage_category = 'converted' AND stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => GREATEST(LEAST(COALESCE((SELECT s.retention_converted_text_days FROM awcms_crm_leads_settings s WHERE s.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid), 90), 90), 7)) <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours' AND (SELECT s.retention_converted_identity_changed_at FROM awcms_crm_leads_settings s WHERE s.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) AT TIME ZONE INTERVAL '0' + interval '30 days' <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours' AND relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours' AND relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => (SELECT s.retention_converted_identity_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND s.retention_converted_identity_months BETWEEN 1 AND 120)) <= now() AT TIME ZONE INTERVAL '0' + interval '96 hours')) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')));

-- Every UNERASED contact point of such a lead, not only a live phone: whether a
-- converted lead without a name still has something to erase depends on all of
-- them. Which one is answered is the function's, and its body is pinned.
CREATE POLICY awcms_crm_lead_contact_points_notice_reader_floor
  ON awcms_crm_lead_contact_points AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_notice_reader
  USING (erased_at IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_contact_points.tenant_id AND l.id = awcms_crm_lead_contact_points.lead_id));

-- 3. The one way in. READ ONLY.
CREATE FUNCTION awcms_crm_lead_erasure_notice_due(
  p_tenant_id uuid,
  p_limit integer,
  p_after_due timestamptz,
  p_after_lead uuid
)
RETURNS TABLE (
  lead_id uuid,
  action text,
  due_at timestamptz,
  contact_point_id uuid,
  value_encrypted text,
  live_phone_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  -- UTC wall time: see "Why the months are counted in UTC" above.
  v_ahead constant timestamp := now() AT TIME ZONE INTERVAL '0' + interval '96 hours';
  v_unconverted integer;
  v_closed integer;
  v_text integer;
  -- Bounds of a branch's own clock, for the index. They never decide: clock +
  -- period <= x needs clock <= x - period + 3 days (what the end of a month can
  -- take away), and clock + period >= x needs clock >= x - period.
  v_from timestamp;
  v_open_from timestamptz;
  v_open_to timestamptz;
  v_closed_from timestamptz;
  v_closed_to timestamptz;
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an
  -- empty answer that reads as "nobody has to be told".
  IF v_context IS NULL OR p_tenant_id IS NULL
     OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'lead erasure notices are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- Half a cursor would silently start again or skip.
  IF (p_after_due IS NULL) <> (p_after_lead IS NULL) THEN
    RAISE EXCEPTION 'the cursor is a due time and a lead id, or neither'
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 100 THEN
    p_limit := 100;
  END IF;

  -- A legal hold pauses the sweep, so there is nothing to announce.
  IF EXISTS (
    SELECT 1
    FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')
  ) THEN
    RETURN;
  END IF;

  SELECT s.retention_unconverted_months, s.retention_closed_months,
         s.retention_converted_text_days
    INTO v_unconverted, v_closed, v_text
  FROM awcms_crm_leads_settings s
  WHERE s.tenant_id = p_tenant_id;

  v_unconverted := GREATEST(LEAST(COALESCE(v_unconverted, 12), 12), 1);
  v_closed := GREATEST(LEAST(COALESCE(v_closed, 6), 6), 1);
  v_text := GREATEST(LEAST(COALESCE(v_text, 90), 90), 7);

  v_from := COALESCE(p_after_due AT TIME ZONE INTERVAL '0', '-infinity');
  v_open_from := (v_from - make_interval(months => v_unconverted)) AT TIME ZONE INTERVAL '0';
  v_open_to := (v_ahead - make_interval(months => v_unconverted) + interval '3 days') AT TIME ZONE INTERVAL '0';
  v_closed_from := (v_from - make_interval(months => v_closed)) AT TIME ZONE INTERVAL '0';
  v_closed_to := (v_ahead - make_interval(months => v_closed) + interval '3 days') AT TIME ZONE INTERVAL '0';

  -- With the sweep in UTC, `due_at` is a "not before" time: the sweep takes the
  -- lead at its first pass after it at which its own condition is true. Each WHERE
  -- below is the sweep's own, with every comparison turned round, and the
  -- BETWEEN of the index bounds beside it.
  RETURN QUERY
  WITH due AS (
    SELECT l.id, 'anonymize'::text AS what,
           (l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months =>
             CASE WHEN l.stage_category IN ('lost', 'disqualified')
                  THEN v_closed ELSE v_unconverted END)) AS at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND (
        (
          l.stage_category IN ('new', 'working', 'qualified')
          AND l.stage_entered_at BETWEEN v_open_from AND v_open_to
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_unconverted) <= v_ahead
        )
        OR (
          l.stage_category IN ('lost', 'disqualified')
          AND l.stage_entered_at BETWEEN v_closed_from AND v_closed_to
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_closed) <= v_ahead
        )
      )
    UNION ALL
    SELECT l.id, 'anonymize_merged'::text,
           GREATEST(
             l.updated_at AT TIME ZONE INTERVAL '0' + interval '30 days',
             l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months =>
               CASE WHEN l.stage_category IN ('lost', 'disqualified')
                    THEN v_closed ELSE v_unconverted END))
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'merged'
      AND l.updated_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
      AND (
        (
          l.stage_category IN ('new', 'working', 'qualified')
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_unconverted) <= v_ahead
        )
        OR (
          l.stage_category IN ('lost', 'disqualified')
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_closed) <= v_ahead
        )
      )
    UNION ALL
    SELECT l.id, 'erase_identity'::text,
           GREATEST(
             l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text),
             w.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0'
               + interval '30 days',
             l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days',
             l.relationship_ended_at AT TIME ZONE INTERVAL '0'
               + make_interval(months => w.retention_converted_identity_months))
    FROM awcms_crm_leads l
    JOIN awcms_crm_leads_settings w ON w.tenant_id = l.tenant_id
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND l.stage_category = 'converted'
      AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text) <= v_ahead
      AND EXISTS (
        SELECT 1 FROM awcms_crm_leads_settings s
        WHERE s.tenant_id = l.tenant_id
          AND s.retention_converted_identity_months BETWEEN 1 AND 120
          AND s.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => s.retention_converted_identity_months) <= v_ahead
      )
      AND l.display_name IS NOT NULL
    UNION ALL
    SELECT l.id, 'erase_identity'::text,
           GREATEST(
             l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text),
             w.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0'
               + interval '30 days',
             l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days',
             l.relationship_ended_at AT TIME ZONE INTERVAL '0'
               + make_interval(months => w.retention_converted_identity_months))
    FROM awcms_crm_leads l
    JOIN awcms_crm_leads_settings w ON w.tenant_id = l.tenant_id
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND l.stage_category = 'converted'
      AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text) <= v_ahead
      AND EXISTS (
        SELECT 1 FROM awcms_crm_leads_settings s
        WHERE s.tenant_id = l.tenant_id
          AND s.retention_converted_identity_months BETWEEN 1 AND 120
          AND s.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => s.retention_converted_identity_months) <= v_ahead
      )
      AND l.display_name IS NULL
      AND EXISTS (
        SELECT 1 FROM awcms_crm_lead_contact_points c
        WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id
          AND c.erased_at IS NULL
      )
  ), page AS (
    -- A keyset cursor, because an answered lead stays in the window for days and
    -- would otherwise fill every page.
    SELECT d.id, d.what, d.at AT TIME ZONE INTERVAL '0' AS at
    FROM due d
    WHERE p_after_due IS NULL
       OR (d.at AT TIME ZONE INTERVAL '0', d.id) > (p_after_due, p_after_lead)
    ORDER BY d.at, d.id
    LIMIT p_limit
  )
  SELECT p.id, p.what, p.at, phone.id, phone.value, COALESCE(phone.live, 0)
  FROM page p
  LEFT JOIN LATERAL (
    -- The newest live phone. The count is taken before the LIMIT.
    SELECT c.id, c.value_encrypted AS value, (count(*) OVER ())::integer AS live
    FROM awcms_crm_lead_contact_points c
    WHERE c.tenant_id = p_tenant_id AND c.lead_id = p.id
      AND c.kind = 'phone' AND c.revoked_at IS NULL AND c.erased_at IS NULL
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1
  ) phone ON true
  ORDER BY p.at, p.id;
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_erasure_notice_due(uuid, integer, timestamptz, uuid) IS
  'Issue #2378. The leads of the transaction tenant whose period for anonymize, anonymize_merged or erase_identity ends within 96 hours or has ended (due_at in the past = overdue), oldest due time first, at most 100, with the ciphertext of the newest live phone and the number of live phones. due_at is a "not before" time (while the sweep runs in UTC) and no promise: a lead that moves stage or comes under a hold drops out. No lead id argument, refuses any other tenant, a legal hold answers nothing. READ ONLY. SECURITY DEFINER owned by awcms_crm_lead_notice_reader; EXECUTE for awcms_worker. Its condition is that of awcms_crm_lead_retention_due by the due date: change them together.';

REVOKE ALL ON FUNCTION awcms_crm_lead_erasure_notice_due(uuid, integer, timestamptz, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_erasure_notice_due(uuid, integer, timestamptz, uuid)
  TO awcms_worker;
ALTER FUNCTION awcms_crm_lead_erasure_notice_due(uuid, integer, timestamptz, uuid)
  OWNER TO awcms_crm_lead_notice_reader;
