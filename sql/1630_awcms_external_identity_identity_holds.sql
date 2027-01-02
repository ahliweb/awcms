-- data_lifecycle -- a legal hold on ANY identity data keeps the external
-- identity links of a removed SSO provider (Issue #1397, owner decision of 2
-- January 2027). Forward-only; sql/1620 is not edited: two of its functions are
-- replaced here, with the same signature, owner and EXECUTE.
--
-- A link is identity data, so it follows the rule account erasure uses
-- (sql/881, sql/1192, sql/1250): an active hold on the whole tenant, or on an
-- `identity_access.*` or `profile_identity.*` descriptor, keeps it. Before,
-- only a hold on `identity_access.auth_providers` or on the tenant did.
--
--   * purge: the link DELETE asks the wider question, before its LIMIT. A held
--     link keeps its provider. A provider that no link is left on still follows
--     its own descriptor only.
--   * held count: a link such a hold keeps is held, and so is its provider.
--
-- The owner role already reads the three hold columns: no new grant.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE OR REPLACE FUNCTION awcms_auth_providers_retention_purge(
  p_tenant_id uuid,
  p_cutoff timestamptz,
  p_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
VOLATILE
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_cutoff timestamptz := LEAST(p_cutoff, now() - interval '180 days');
  v_limit integer := LEAST(GREATEST(coalesce(p_limit, 0), 0), 1000);
  v_links integer;
  v_providers integer;
BEGIN
  IF p_tenant_id IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_auth_providers_retention_purge: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_auth_providers_retention_purge: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  DELETE FROM awcms_external_identities e
  WHERE e.tenant_id = p_tenant_id
    AND NOT EXISTS (
      SELECT 1 FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = p_tenant_id
        AND h.status = 'active'
        AND (h.descriptor_key IS NULL
             OR h.descriptor_key LIKE 'identity\_access.%'
             OR h.descriptor_key LIKE 'profile\_identity.%')
    )
    AND e.id IN (
      SELECT l.id
      FROM awcms_auth_providers d
      JOIN awcms_external_identities l
        ON l.tenant_id = d.tenant_id AND l.provider_id = d.id
      WHERE d.tenant_id = p_tenant_id
        AND d.deleted_at < v_cutoff
        AND NOT EXISTS (
          SELECT 1 FROM awcms_oidc_auth_requests r
          WHERE r.tenant_id = d.tenant_id AND r.provider_id = d.id
        )
        AND EXISTS (
          SELECT 1 FROM awcms_identities i
          WHERE i.tenant_id = l.tenant_id AND i.id = l.identity_id
            AND NOT EXISTS (
              SELECT 1 FROM awcms_processing_restrictions pr
              WHERE pr.tenant_id = i.tenant_id
                AND pr.profile_id = i.profile_id
                AND pr.status IN ('requested', 'applied')
            )
        )
      ORDER BY d.deleted_at, d.id, l.id
      LIMIT v_limit
    );

  GET DIAGNOSTICS v_links = ROW_COUNT;

  DELETE FROM awcms_auth_providers p
  WHERE p.tenant_id = p_tenant_id
    AND p.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = p_tenant_id
        AND h.status = 'active'
        AND (h.descriptor_key IS NULL
             OR h.descriptor_key = 'identity_access.auth_providers')
    )
    AND p.id IN (
      SELECT d.id FROM awcms_auth_providers d
      WHERE d.tenant_id = p_tenant_id
        AND d.deleted_at < v_cutoff
        AND NOT EXISTS (
          SELECT 1 FROM awcms_external_identities e
          WHERE e.tenant_id = d.tenant_id AND e.provider_id = d.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM awcms_oidc_auth_requests r
          WHERE r.tenant_id = d.tenant_id AND r.provider_id = d.id
        )
      ORDER BY d.deleted_at, d.id
      LIMIT v_limit - v_links
    );

  GET DIAGNOSTICS v_providers = ROW_COUNT;

  RETURN v_links + v_providers;
END;
$function$;

CREATE OR REPLACE FUNCTION awcms_auth_providers_retention_held_count(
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
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_cutoff timestamptz := LEAST(p_cutoff, now() - interval '180 days');
  v_links integer;
  v_providers integer;
BEGIN
  IF p_tenant_id IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_auth_providers_retention_held_count: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_auth_providers_retention_held_count: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  SELECT count(*)::integer, count(DISTINCT d.id)::integer
    INTO v_links, v_providers
  FROM awcms_auth_providers d
  JOIN awcms_external_identities l
    ON l.tenant_id = d.tenant_id AND l.provider_id = d.id
  WHERE d.tenant_id = p_tenant_id
    AND d.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_oidc_auth_requests r
      WHERE r.tenant_id = d.tenant_id AND r.provider_id = d.id
    )
    AND (
      EXISTS (
        SELECT 1 FROM awcms_data_lifecycle_legal_holds h
        WHERE h.tenant_id = p_tenant_id
          AND h.status = 'active'
          AND (h.descriptor_key IS NULL
               OR h.descriptor_key LIKE 'identity\_access.%'
               OR h.descriptor_key LIKE 'profile\_identity.%')
      )
      OR NOT EXISTS (
        SELECT 1 FROM awcms_identities i
        WHERE i.tenant_id = l.tenant_id AND i.id = l.identity_id
          AND NOT EXISTS (
            SELECT 1 FROM awcms_processing_restrictions pr
            WHERE pr.tenant_id = i.tenant_id
              AND pr.profile_id = i.profile_id
              AND pr.status IN ('requested', 'applied')
          )
      )
    );

  RETURN v_links + v_providers;
END;
$function$;

COMMENT ON FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer) IS
  'Issue #1397: deletes the external identity links of SSO providers of the transaction tenant removed more than 180 days ago, except those of a restricted person and except while an active legal hold covers the tenant or identity data (identity_access.*, profile_identity.*), then the providers that no link and no sign-in request refers to, unless a hold on the tenant or on identity_access.auth_providers keeps them.';
