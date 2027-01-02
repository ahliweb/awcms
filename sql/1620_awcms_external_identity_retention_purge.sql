-- data_lifecycle -- the external identity links of a removed SSO provider are
-- deleted together with the provider, 180 days after its `deleted_at` (Issue
-- #1397, owner decision of 2 January 2027). Forward-only; sql/1610 is not
-- edited: its two provider functions are replaced here.
--
-- ## What goes
--
-- A provider is DUE when `deleted_at` is older than the period and no sign-in
-- request refers to it. One call of the purge deletes, within one batch:
--
--   1. the links of due providers of the transaction tenant, then
--   2. the due providers that no link is left on.
--
-- A live provider has no `deleted_at`, so neither it nor its links can go. While
-- a sign-in request refers to a provider, the provider and its links stay.
--
-- ## Holds
--
-- A link is data of a person, so a processing restriction, or a request for one,
-- keeps it (ADR-0203 section 7 point 1): the person is found through
-- identity and profile. The provider stays with it; the other links still go. A
-- link whose identity is not found in the tenant stays too. The condition is
-- inside the function, before its LIMIT.
--
-- A legal hold on `identity_access.auth_providers`, or on the whole tenant,
-- keeps both. Both DELETE statements ask.
--
-- ## Counts
--
--   * `_count`: every row that is due, links and providers, held ones included;
--   * `_held_count`: of those, what a restriction keeps;
--   * `_linked_count`: of those, the links.
--
-- The owner role of sql/1610 gains DELETE on the link table and column SELECT on
-- what the condition reads: no login address, no subject, no note or reason.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. What the owner role reads and deletes on top of sql/1610 ------------------
GRANT SELECT (id, identity_id)
  ON awcms_external_identities TO awcms_auth_provider_purger;
GRANT DELETE ON awcms_external_identities TO awcms_auth_provider_purger;
GRANT SELECT (id, profile_id, tenant_id)
  ON awcms_identities TO awcms_auth_provider_purger;
GRANT SELECT (profile_id, status, tenant_id)
  ON awcms_processing_restrictions TO awcms_auth_provider_purger;

-- 2. The two replaced functions (same signature, owner and EXECUTE) ------------
CREATE OR REPLACE FUNCTION awcms_auth_providers_retention_count(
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
      'awcms_auth_providers_retention_count: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_auth_providers_retention_count: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  SELECT count(*)::integer INTO v_links
  FROM awcms_auth_providers d
  JOIN awcms_external_identities l
    ON l.tenant_id = d.tenant_id AND l.provider_id = d.id
  WHERE d.tenant_id = p_tenant_id
    AND d.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_oidc_auth_requests r
      WHERE r.tenant_id = d.tenant_id AND r.provider_id = d.id
    );

  SELECT count(*)::integer INTO v_providers
  FROM awcms_auth_providers p
  WHERE p.tenant_id = p_tenant_id
    AND p.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_oidc_auth_requests r
      WHERE r.tenant_id = p.tenant_id AND r.provider_id = p.id
    );

  RETURN v_links + v_providers;
END;
$function$;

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
             OR h.descriptor_key = 'identity_access.auth_providers')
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

-- 3. The two new count functions ------------------------------------------------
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
    AND NOT EXISTS (
      SELECT 1 FROM awcms_identities i
      WHERE i.tenant_id = l.tenant_id AND i.id = l.identity_id
        AND NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          WHERE pr.tenant_id = i.tenant_id
            AND pr.profile_id = i.profile_id
            AND pr.status IN ('requested', 'applied')
        )
    );

  RETURN v_links + v_providers;
END;
$function$;

CREATE OR REPLACE FUNCTION awcms_auth_providers_retention_linked_count(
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
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_auth_providers_retention_linked_count: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_auth_providers_retention_linked_count: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM awcms_auth_providers d
  JOIN awcms_external_identities l
    ON l.tenant_id = d.tenant_id AND l.provider_id = d.id
  WHERE d.tenant_id = p_tenant_id
    AND d.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_oidc_auth_requests r
      WHERE r.tenant_id = d.tenant_id AND r.provider_id = d.id
    );

  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_auth_providers_retention_held_count(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_auth_providers_retention_linked_count(uuid, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_held_count(uuid, timestamptz) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_linked_count(uuid, timestamptz) TO awcms_worker;

GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_held_count(uuid, timestamptz) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_linked_count(uuid, timestamptz) TO awcms_app;

ALTER FUNCTION awcms_auth_providers_retention_held_count(uuid, timestamptz)
  OWNER TO awcms_auth_provider_purger;
ALTER FUNCTION awcms_auth_providers_retention_linked_count(uuid, timestamptz)
  OWNER TO awcms_auth_provider_purger;

COMMENT ON FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer) IS
  'Issue #1397: deletes the external identity links of SSO providers of the transaction tenant removed more than 180 days ago, except those of a restricted person, then the providers that no link and no sign-in request refers to.';
