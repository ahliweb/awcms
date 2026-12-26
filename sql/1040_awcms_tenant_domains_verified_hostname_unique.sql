-- tenant_domain -- a hostname is held by the tenant that proved it, not by the
-- first one that typed it (ADR-0106 amendment 1). Forward-only.
--
-- ## Why
--
-- `sql/046` made `normalized_hostname` unique over ALL live rows, so a claim in
-- `pending_verification` or `failed` kept every other tenant from adding the same
-- hostname, for as long as the row existed, and the refusal told them that
-- somebody had it. Since ADR-0106 only a DNS proof activates a hostname, so only
-- a proven row needs to be unique.
--
-- ## The two indexes that replace it
--
-- 1. `..._tenant_hostname_dedup`: one live row per hostname WITHIN a tenant.
-- 2. `..._verified_hostname_dedup`: one PROVEN row per hostname in the whole
--    deployment. Proven is `active`, or `suspended` with `verified_at` set. A
--    PATCH can move a row that was never verified to `suspended`; without the
--    second condition that row would hold the hostname with no proof.
--
-- The old index was stricter than both together, so no existing row can violate
-- them. The new ones are built before the old one is dropped; the whole file is
-- one transaction.
--
-- ## The lookup function (`sql/048`)
--
-- It returned every live row for a hostname and its callers read the first one.
-- That was one row at most; with several claims it could now be somebody's
-- unproven claim, and the tenant that is served at the hostname would stop
-- resolving. It now returns the `active` row only, which the second index keeps
-- to one. Every caller already treated any other status as "no tenant", so no
-- answer changes. Still one query for every outcome (the timing note of
-- `sql/048`). `CREATE OR REPLACE` keeps the owner `awcms_domain_bootstrap`, the
-- grants and the policy.
--
-- ## Rollback
--
-- A later migration can restore the old index only while no two tenants have a
-- live row for one hostname. The application of this release needs the new names.

CREATE UNIQUE INDEX awcms_tenant_domains_tenant_hostname_dedup
  ON awcms_tenant_domains (tenant_id, normalized_hostname)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX awcms_tenant_domains_verified_hostname_dedup
  ON awcms_tenant_domains (normalized_hostname)
  WHERE deleted_at IS NULL
    AND (status = 'active'
      OR (status = 'suspended' AND verified_at IS NOT NULL));

DROP INDEX awcms_tenant_domains_normalized_hostname_dedup;

CREATE OR REPLACE FUNCTION awcms_resolve_tenant_domain_lookup(
  p_normalized_hostname text
)
RETURNS TABLE (
  tenant_id uuid,
  domain_status text,
  is_primary boolean,
  route_mode text,
  tenant_status text,
  tenant_code text,
  tenant_name text,
  default_locale text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT
    d.tenant_id,
    d.status AS domain_status,
    d.is_primary,
    d.route_mode,
    t.status AS tenant_status,
    t.tenant_code,
    t.tenant_name,
    t.default_locale
  FROM awcms_tenant_domains AS d
  JOIN awcms_tenants AS t ON t.id = d.tenant_id
  WHERE d.normalized_hostname = p_normalized_hostname
    AND d.status = 'active'
    AND d.deleted_at IS NULL;
$function$;

COMMENT ON FUNCTION awcms_resolve_tenant_domain_lookup(text) IS
  'Narrow SECURITY DEFINER bootstrap read for hostname -> tenant lookup before tenant context exists. Owned by the dedicated NOLOGIN awcms_domain_bootstrap role (NOT a superuser), which an explicit FOR SELECT TO awcms_domain_bootstrap USING (true) policy lets read awcms_tenant_domains under FORCE RLS; the same role has no login and no members, so nothing else can act as it. Returns the one active, non-deleted row of a normalized hostname (awcms_tenant_domains_verified_hostname_dedup keeps it to one), or nothing: an unproven claim of another tenant is never returned. Joins the (already RLS-free) awcms_tenants row in the same call so the TypeScript resolver needs exactly one round trip regardless of outcome. Returns only tenant_id/domain_status/is_primary/route_mode/tenant_status/tenant_code/tenant_name/default_locale. Never returns verification_token_hash, verification_record_value, or raw hostname. EXECUTE restricted to awcms_app.';
