-- data_lifecycle -- the automatic erasure of a profile waits for its notice
-- (Issue #2405, ADR-0188). Forward-only; `sql/940` is applied and is NOT edited.
--
-- Until now a profile was erased as soon as its 90 days were over. From here on the
-- role that erases (`awcms_profile_anonymizer`) also needs the row of
-- `awcms_data_lifecycle_erasure_notices` for this deletion:
--
--   * the notice before was queued at least 72 hours ago, or this transaction asked
--     again and found that the person cannot be told; and
--   * this transaction recorded the notice after.
--
-- Both are RESTRICTIVE policies on the clock of the database, so a function body or
-- a job that forgets the notice erases nothing. A job of an older release therefore
-- erases no profile on this schema.
--
-- The identifiers hold the address that the notice needs. They go with their profile
-- or after it, never before. An identifier that was deleted on its own keeps its own
-- 90 days: nothing in this repository deletes one on its own.

GRANT SELECT (tenant_id, profile_id, episode_started_at, before_outcome,
              before_recorded_at, after_recorded_at)
  ON awcms_data_lifecycle_erasure_notices TO awcms_profile_anonymizer;

DROP POLICY IF EXISTS awcms_profiles_anonymizer_notice_floor ON awcms_profiles;
CREATE POLICY awcms_profiles_anonymizer_notice_floor
  ON awcms_profiles AS RESTRICTIVE FOR UPDATE TO awcms_profile_anonymizer
  USING (
    EXISTS (
      SELECT 1 FROM awcms_data_lifecycle_erasure_notices n
      WHERE n.tenant_id = awcms_profiles.tenant_id
        AND n.profile_id = awcms_profiles.id
        AND n.episode_started_at = awcms_profiles.deleted_at
        AND n.after_recorded_at = now()
        AND (
          (n.before_outcome = 'queued'
           AND n.before_recorded_at <= now() - interval '72 hours')
          OR (n.before_outcome <> 'queued' AND n.before_recorded_at = now())
        )
    )
  );

DROP POLICY IF EXISTS awcms_profile_identifiers_anonymizer_notice_floor
  ON awcms_profile_identifiers;
CREATE POLICY awcms_profile_identifiers_anonymizer_notice_floor
  ON awcms_profile_identifiers AS RESTRICTIVE FOR UPDATE TO awcms_profile_anonymizer
  USING (
    (deleted_at IS NOT NULL AND deleted_at <= now() - interval '90 days')
    OR EXISTS (
      SELECT 1 FROM awcms_profiles p
      WHERE p.tenant_id = awcms_profile_identifiers.tenant_id
        AND p.id = awcms_profile_identifiers.profile_id
        AND p.display_name = '[erased]'
        AND p.legal_name = '[erased]'
    )
  );

-- The due list of `sql/940` with the notice added, so that the dry run counts what a
-- run can really erase. Owner and grants stay as they are.
CREATE OR REPLACE FUNCTION awcms_retained_profile_eligible(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (kind text, row_id uuid, due_since timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an
  -- empty answer that reads as "nothing is due".
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'retained profiles are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 1000 THEN
    p_limit := 1000;
  END IF;

  -- A legal hold that reaches the class pauses all of it (fail closed).
  IF EXISTS (
    SELECT 1
    FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (
        h.descriptor_key IS NULL
        OR h.descriptor_key LIKE 'profile\_identity.%'
      )
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  (
    SELECT 'profile'::text, p.id, p.deleted_at
    FROM awcms_profiles p
    WHERE p.tenant_id = p_tenant_id
      AND p.deleted_at IS NOT NULL
      AND p.deleted_at <= now() - interval '90 days'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_identities ri
        WHERE ri.tenant_id = p_tenant_id AND ri.profile_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_procurement_suppliers rs
        WHERE rs.tenant_id = p_tenant_id AND rs.profile_id = p.id
          AND rs.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_hr_employments re
        WHERE re.tenant_id = p_tenant_id AND re.profile_id = p.id
          AND re.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_whatsapp_messages rm
        WHERE rm.tenant_id = p_tenant_id AND rm.profile_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links rl
        WHERE rl.tenant_id = p_tenant_id AND rl.profile_id = p.id
      )
      AND (
        p.display_name IS DISTINCT FROM '[erased]'
        OR p.legal_name IS DISTINCT FROM '[erased]'
      )
      -- Told 72 hours ago or more, or recorded as somebody who cannot be told.
      AND EXISTS (
        SELECT 1 FROM awcms_data_lifecycle_erasure_notices n
        WHERE n.tenant_id = p_tenant_id AND n.profile_id = p.id
          AND n.episode_started_at = p.deleted_at
          AND (n.before_outcome <> 'queued'
               OR n.before_recorded_at <= now() - interval '72 hours')
      )
    ORDER BY p.deleted_at, p.id
    LIMIT p_limit
  )
  UNION ALL
  (
    SELECT 'identifier'::text, d.id, d.due_since
    FROM (
      SELECT i.id,
             -- No join to awcms_profiles: the owner role sees only profiles past
             -- the floor, so a join would drop an identifier deleted on its own
             -- whose profile is live. NULLs are ignored by LEAST.
             LEAST(
               i.deleted_at,
               (SELECT pr.deleted_at FROM awcms_profiles pr
                WHERE pr.id = i.profile_id AND pr.tenant_id = i.tenant_id)
             ) AS due_since
      FROM awcms_profile_identifiers i
      WHERE i.tenant_id = p_tenant_id
        AND (
          (i.deleted_at IS NOT NULL AND i.deleted_at <= now() - interval '90 days')
          OR EXISTS (
            SELECT 1 FROM awcms_profiles pr
            WHERE pr.id = i.profile_id AND pr.tenant_id = i.tenant_id
              AND pr.deleted_at IS NOT NULL
              AND pr.deleted_at <= now() - interval '90 days'
              AND NOT EXISTS (
                SELECT 1 FROM awcms_identities ri
                WHERE ri.tenant_id = p_tenant_id AND ri.profile_id = pr.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_procurement_suppliers rs
                WHERE rs.tenant_id = p_tenant_id AND rs.profile_id = pr.id
                  AND rs.deleted_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_hr_employments re
                WHERE re.tenant_id = p_tenant_id AND re.profile_id = pr.id
                  AND re.deleted_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_whatsapp_messages rm
                WHERE rm.tenant_id = p_tenant_id AND rm.profile_id = pr.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_profile_entity_links rl
                WHERE rl.tenant_id = p_tenant_id AND rl.profile_id = pr.id
              )
              -- With its profile, or after it (an erased profile stays erased).
              AND (
                (pr.display_name = '[erased]' AND pr.legal_name = '[erased]')
                OR EXISTS (
                  SELECT 1 FROM awcms_data_lifecycle_erasure_notices n
                  WHERE n.tenant_id = p_tenant_id AND n.profile_id = pr.id
                    AND n.episode_started_at = pr.deleted_at
                    AND (n.before_outcome <> 'queued'
                         OR n.before_recorded_at <= now() - interval '72 hours')
                )
              )
          )
        )
        AND (
          i.normalized_value IS DISTINCT FROM '[erased]'
          OR i.masked_value IS DISTINCT FROM '[erased]'
          OR i.value_encrypted IS DISTINCT FROM '[erased]'
          OR i.value_hash NOT LIKE '[erased]:%'
          OR i.value_hash_keyed IS NULL
          OR i.value_hash_keyed NOT LIKE '[erased]:%'
        )
    ) d
    ORDER BY d.due_since, d.id
    LIMIT p_limit
  );
END;
$function$;
