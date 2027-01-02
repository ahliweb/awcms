-- data_lifecycle -- the last purges of the periods approved on 31 December 2026
-- (Issue #1397). Forward-only; no applied migration is edited.
--
--   * removed SSO providers: 180 days after `deleted_at`;
--   * removed tenant domains: 180 days after `deleted_at`;
--   * module health checks: 90 days after `checked_at`.
--
-- ## Why functions, and not table GRANTs to `awcms_worker`
--
-- The worker holds no privilege on SSO providers (sql/304), no write on the
-- hostname to tenant mapping (sql/069) and none on the module catalogue
-- (sql/021). A DELETE grant would also need reads of the tables that keep a
-- removed row, one of which is revoked from the worker (sql/325). So each table
-- gets two narrow SECURITY DEFINER functions, a count and a bounded delete:
--
--   1. owned by a dedicated NOLOGIN, memberless role per table that holds column
--      SELECT on what the statements read, and DELETE on that one table;
--   2. NO policy is added: the owner is NOBYPASSRLS and subject to tenant
--      isolation, and a tenant function refuses any tenant but the transaction's;
--   3. the age floor is inside the function: a later cutoff is replaced by it;
--   4. a removed row stays while another row refers to it;
--   5. EXECUTE revoked from PUBLIC and granted to `awcms_worker`, and to
--      `awcms_app`, which runs the dry run and the job where no worker login is
--      configured (it holds DELETE on these tables since sql/019 anyway).
--
-- A legal hold is checked twice: by the engine, under the tenant's retention
-- lock, in the transaction that calls the purge; and by each tenant purge
-- function itself, so a direct call deletes nothing of a held tenant. A count
-- function does not ask: the dry run reports held rows as held. The global
-- health table has no tenant, so no hold reaches it.
--
-- A NULL cutoff is refused: LEAST ignores NULL and would answer the floor.
--
-- The ciphertext of a removed SSO provider is already gone (sql/1450).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. The purges filter and order by these. The domain index exists (sql/046).
CREATE INDEX IF NOT EXISTS awcms_auth_providers_tenant_deleted_idx
  ON awcms_auth_providers (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_module_health_checks_checked_idx
  ON awcms_module_health_checks (checked_at);

-- 2. The owner roles -----------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_auth_provider_purger'
  ) THEN
    CREATE ROLE awcms_auth_provider_purger
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_tenant_domain_purger'
  ) THEN
    CREATE ROLE awcms_tenant_domain_purger
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_module_health_purger'
  ) THEN
    CREATE ROLE awcms_module_health_purger
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_auth_provider_purger
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
ALTER ROLE awcms_tenant_domain_purger
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
ALTER ROLE awcms_module_health_purger
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_auth_provider_purger;
GRANT USAGE ON SCHEMA public TO awcms_tenant_domain_purger;
GRANT USAGE ON SCHEMA public TO awcms_module_health_purger;

GRANT SELECT (deleted_at, id, tenant_id)
  ON awcms_auth_providers TO awcms_auth_provider_purger;
GRANT DELETE ON awcms_auth_providers TO awcms_auth_provider_purger;
GRANT SELECT (provider_id, tenant_id)
  ON awcms_external_identities TO awcms_auth_provider_purger;
GRANT SELECT (provider_id, tenant_id)
  ON awcms_oidc_auth_requests TO awcms_auth_provider_purger;
GRANT SELECT (descriptor_key, status, tenant_id)
  ON awcms_data_lifecycle_legal_holds TO awcms_auth_provider_purger;

GRANT SELECT (deleted_at, id, tenant_id)
  ON awcms_tenant_domains TO awcms_tenant_domain_purger;
GRANT DELETE ON awcms_tenant_domains TO awcms_tenant_domain_purger;
GRANT SELECT (tenant_domain_id, tenant_id)
  ON awcms_engagement_source_domains TO awcms_tenant_domain_purger;
GRANT SELECT (descriptor_key, status, tenant_id)
  ON awcms_data_lifecycle_legal_holds TO awcms_tenant_domain_purger;

GRANT SELECT (checked_at, id)
  ON awcms_module_health_checks TO awcms_module_health_purger;
GRANT DELETE ON awcms_module_health_checks TO awcms_module_health_purger;

-- 3. Removed SSO providers -----------------------------------------------------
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
  v_count integer;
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

  SELECT count(*)::integer INTO v_count
  FROM awcms_auth_providers p
  WHERE p.tenant_id = p_tenant_id
    AND p.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_external_identities e
      WHERE e.tenant_id = p.tenant_id AND e.provider_id = p.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_oidc_auth_requests r
      WHERE r.tenant_id = p.tenant_id AND r.provider_id = p.id
    );

  RETURN v_count;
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
  v_count integer;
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
      LIMIT v_limit
    );

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$function$;

-- 4. Removed tenant domains ----------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_tenant_domains_retention_count(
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
      'awcms_tenant_domains_retention_count: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_tenant_domains_retention_count: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM awcms_tenant_domains t
  WHERE t.tenant_id = p_tenant_id
    AND t.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_engagement_source_domains s
      WHERE s.tenant_id = t.tenant_id AND s.tenant_domain_id = t.id
    );

  RETURN v_count;
END;
$function$;

CREATE OR REPLACE FUNCTION awcms_tenant_domains_retention_purge(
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
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_tenant_domains_retention_purge: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_tenant_domains_retention_purge: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  DELETE FROM awcms_tenant_domains t
  WHERE t.tenant_id = p_tenant_id
    AND t.deleted_at < v_cutoff
    AND NOT EXISTS (
      SELECT 1 FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = p_tenant_id
        AND h.status = 'active'
        AND (h.descriptor_key IS NULL
             OR h.descriptor_key = 'tenant_domain.tenant_domains')
    )
    AND t.id IN (
      SELECT d.id FROM awcms_tenant_domains d
      WHERE d.tenant_id = p_tenant_id
        AND d.deleted_at < v_cutoff
        AND NOT EXISTS (
          SELECT 1 FROM awcms_engagement_source_domains s
          WHERE s.tenant_id = d.tenant_id AND s.tenant_domain_id = d.id
        )
      ORDER BY d.deleted_at, d.id
      LIMIT v_limit
    );

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$function$;

-- 5. Module health checks (global table: no tenant, no RLS) --------------------
CREATE OR REPLACE FUNCTION awcms_module_health_checks_retention_count(
  p_cutoff timestamptz
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_cutoff timestamptz := LEAST(p_cutoff, now() - interval '90 days');
  v_count integer;
BEGIN
  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_module_health_checks_retention_count: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM awcms_module_health_checks h
  WHERE h.checked_at < v_cutoff;

  RETURN v_count;
END;
$function$;

CREATE OR REPLACE FUNCTION awcms_module_health_checks_retention_purge(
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
  v_cutoff timestamptz := LEAST(p_cutoff, now() - interval '90 days');
  v_limit integer := LEAST(GREATEST(coalesce(p_limit, 0), 0), 1000);
  v_count integer;
BEGIN
  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'awcms_module_health_checks_retention_purge: the cutoff must not be NULL'
      USING ERRCODE = '22004';
  END IF;

  DELETE FROM awcms_module_health_checks h
  WHERE h.id IN (
    SELECT d.id FROM awcms_module_health_checks d
    WHERE d.checked_at < v_cutoff
    ORDER BY d.checked_at, d.id
    LIMIT v_limit
  );

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$function$;

-- 6. Who may execute, and who owns ---------------------------------------------
REVOKE ALL ON FUNCTION awcms_auth_providers_retention_count(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_tenant_domains_retention_count(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_tenant_domains_retention_purge(uuid, timestamptz, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_module_health_checks_retention_count(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_module_health_checks_retention_purge(timestamptz, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_count(uuid, timestamptz) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_tenant_domains_retention_count(uuid, timestamptz) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_tenant_domains_retention_purge(uuid, timestamptz, integer) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_module_health_checks_retention_count(timestamptz) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_module_health_checks_retention_purge(timestamptz, integer) TO awcms_worker;

GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_count(uuid, timestamptz) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_tenant_domains_retention_count(uuid, timestamptz) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_tenant_domains_retention_purge(uuid, timestamptz, integer) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_module_health_checks_retention_count(timestamptz) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_module_health_checks_retention_purge(timestamptz, integer) TO awcms_app;

ALTER FUNCTION awcms_auth_providers_retention_count(uuid, timestamptz)
  OWNER TO awcms_auth_provider_purger;
ALTER FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer)
  OWNER TO awcms_auth_provider_purger;
ALTER FUNCTION awcms_tenant_domains_retention_count(uuid, timestamptz)
  OWNER TO awcms_tenant_domain_purger;
ALTER FUNCTION awcms_tenant_domains_retention_purge(uuid, timestamptz, integer)
  OWNER TO awcms_tenant_domain_purger;
ALTER FUNCTION awcms_module_health_checks_retention_count(timestamptz)
  OWNER TO awcms_module_health_purger;
ALTER FUNCTION awcms_module_health_checks_retention_purge(timestamptz, integer)
  OWNER TO awcms_module_health_purger;

COMMENT ON FUNCTION awcms_auth_providers_retention_purge(uuid, timestamptz, integer) IS
  'Issue #1397: deletes removed SSO providers of the transaction tenant older than 180 days that no external identity or sign-in request refers to.';
COMMENT ON FUNCTION awcms_tenant_domains_retention_purge(uuid, timestamptz, integer) IS
  'Issue #1397: deletes removed domains of the transaction tenant older than 180 days that no website source refers to.';
COMMENT ON FUNCTION awcms_module_health_checks_retention_purge(timestamptz, integer) IS
  'Issue #1397: deletes module health check records older than 90 days.';
