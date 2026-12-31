-- data_lifecycle -- the next retention periods of Issue #1397 (owner decisions of
-- 31 December 2026 and 1 January 2027). Forward-only; no applied migration is
-- edited.
--
--   * soft-deleted content and configuration: 180 days after `deleted_at`;
--   * revisions of a post: the newest 50 are kept;
--   * the client secret of a removed SSO provider: cleared on removal (the row
--     itself falls under the 180 days);
--   * module health check results: 90 days;
--   * three append-only histories: kept forever. The worker gets no DELETE on
--     them, only what the dry-run count reads.
--
-- One data change: the stored secret of providers removed before this release
-- is destroyed (section 3). It cannot be recovered; a removed provider cannot be
-- restored by the application either.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. The purge filters by tenant and orders by the cursor column.
CREATE INDEX IF NOT EXISTS awcms_blog_ads_tenant_deleted_idx
  ON awcms_blog_ads (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_blog_menus_tenant_deleted_idx
  ON awcms_blog_menus (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_blog_terms_tenant_deleted_idx
  ON awcms_blog_terms (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_blog_redirects_tenant_deleted_idx
  ON awcms_blog_redirects (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_blog_templates_tenant_deleted_idx
  ON awcms_blog_templates (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_blog_widgets_tenant_deleted_idx
  ON awcms_blog_widgets (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_news_portal_ad_placements_tenant_deleted_idx
  ON awcms_news_portal_ad_placements (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_news_portal_homepage_sections_tenant_deleted_idx
  ON awcms_news_portal_homepage_sections (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_email_templates_tenant_deleted_idx
  ON awcms_email_templates (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_reporting_scheduled_exports_tenant_deleted_idx
  ON awcms_reporting_scheduled_exports (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_auth_providers_tenant_deleted_idx
  ON awcms_auth_providers (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_roles_tenant_deleted_idx
  ON awcms_roles (tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS awcms_blog_revisions_tenant_created_idx
  ON awcms_blog_revisions (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS awcms_domain_event_replays_tenant_created_idx
  ON awcms_domain_event_replays (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS awcms_module_health_checks_checked_at_idx
  ON awcms_module_health_checks (checked_at);

-- 2. The grants.
GRANT SELECT, DELETE ON awcms_blog_ads TO awcms_worker;
GRANT SELECT, DELETE ON awcms_blog_menus TO awcms_worker;
GRANT SELECT, DELETE ON awcms_blog_terms TO awcms_worker;
GRANT SELECT, DELETE ON awcms_blog_redirects TO awcms_worker;
GRANT SELECT, DELETE ON awcms_blog_templates TO awcms_worker;
GRANT SELECT, DELETE ON awcms_blog_widgets TO awcms_worker;
GRANT SELECT, DELETE ON awcms_news_portal_ad_placements TO awcms_worker;
-- sql/870 already granted two columns; add the two the purge reads.
GRANT SELECT (id, deleted_at)
  ON awcms_news_portal_homepage_sections TO awcms_worker;
GRANT DELETE ON awcms_news_portal_homepage_sections TO awcms_worker;
GRANT SELECT, DELETE ON awcms_email_templates TO awcms_worker;
GRANT SELECT, DELETE ON awcms_reporting_scheduled_exports TO awcms_worker;
-- Column-only: never the secret, the client id or the issuer.
GRANT SELECT (id, tenant_id, deleted_at) ON awcms_auth_providers TO awcms_worker;
GRANT DELETE ON awcms_auth_providers TO awcms_worker;
GRANT SELECT, DELETE ON awcms_seo_redirects TO awcms_worker;
GRANT DELETE ON awcms_tenant_domains TO awcms_worker;

GRANT DELETE ON awcms_blog_revisions TO awcms_worker;
GRANT SELECT, DELETE ON awcms_module_health_checks TO awcms_worker;

-- The rows that keep a removed row: the purge only asks whether one exists.
GRANT SELECT (tenant_id, menu_id) ON awcms_blog_menu_items TO awcms_worker;
GRANT SELECT (tenant_id, tenant_domain_id)
  ON awcms_engagement_source_domains TO awcms_worker;
GRANT SELECT (tenant_id, provider_id)
  ON awcms_external_identities TO awcms_worker;
GRANT SELECT (provider_id) ON awcms_oidc_auth_requests TO awcms_worker;

-- Kept forever: the dry run counts these (and finds nothing to delete).
GRANT SELECT (id, tenant_id, occurred_at)
  ON awcms_business_scope_assignment_events TO awcms_worker;
-- Removed roles and offices are kept: no DELETE.
GRANT SELECT (id, tenant_id, deleted_at) ON awcms_roles TO awcms_worker;
GRANT SELECT (id, tenant_id, deleted_at) ON awcms_offices TO awcms_worker;
GRANT SELECT (id, tenant_id, created_at)
  ON awcms_tenant_status_transitions TO awcms_worker;

-- 3. A removed provider holds no secret. The old check demanded one for every
-- row, so it is replaced: exactly one source while the provider exists, and no
-- stored secret once it is removed (an env var NAME is not a secret).
ALTER TABLE awcms_auth_providers
  DROP CONSTRAINT awcms_auth_providers_secret_source_check;

ALTER TABLE awcms_auth_providers NO FORCE ROW LEVEL SECURITY;

UPDATE awcms_auth_providers
  SET client_secret_ciphertext = NULL
  WHERE deleted_at IS NOT NULL AND client_secret_ciphertext IS NOT NULL;

ALTER TABLE awcms_auth_providers FORCE ROW LEVEL SECURITY;

ALTER TABLE awcms_auth_providers
  ADD CONSTRAINT awcms_auth_providers_secret_source_check
  CHECK (
    (deleted_at IS NULL
      AND (client_secret_ciphertext IS NULL) <> (client_secret_env_var IS NULL))
    OR (deleted_at IS NOT NULL AND client_secret_ciphertext IS NULL)
  );

-- 4. The floors: the worker never deletes a live row, nor one removed less than
-- 180 days ago. ANDed with tenant isolation. The worker holds no UPDATE on these
-- tables that could move `deleted_at`.

DROP POLICY IF EXISTS awcms_blog_ads_worker_retention_floor
  ON awcms_blog_ads;

CREATE POLICY awcms_blog_ads_worker_retention_floor
  ON awcms_blog_ads
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_blog_menus_worker_retention_floor
  ON awcms_blog_menus;

CREATE POLICY awcms_blog_menus_worker_retention_floor
  ON awcms_blog_menus
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_blog_terms_worker_retention_floor
  ON awcms_blog_terms;

CREATE POLICY awcms_blog_terms_worker_retention_floor
  ON awcms_blog_terms
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_blog_redirects_worker_retention_floor
  ON awcms_blog_redirects;

CREATE POLICY awcms_blog_redirects_worker_retention_floor
  ON awcms_blog_redirects
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_blog_templates_worker_retention_floor
  ON awcms_blog_templates;

CREATE POLICY awcms_blog_templates_worker_retention_floor
  ON awcms_blog_templates
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_blog_widgets_worker_retention_floor
  ON awcms_blog_widgets;

CREATE POLICY awcms_blog_widgets_worker_retention_floor
  ON awcms_blog_widgets
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_news_portal_ad_placements_worker_retention_floor
  ON awcms_news_portal_ad_placements;

CREATE POLICY awcms_news_portal_ad_placements_worker_retention_floor
  ON awcms_news_portal_ad_placements
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_news_portal_homepage_sections_worker_retention_floor
  ON awcms_news_portal_homepage_sections;

CREATE POLICY awcms_news_portal_homepage_sections_worker_retention_floor
  ON awcms_news_portal_homepage_sections
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_email_templates_worker_retention_floor
  ON awcms_email_templates;

CREATE POLICY awcms_email_templates_worker_retention_floor
  ON awcms_email_templates
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_reporting_scheduled_exports_worker_retention_floor
  ON awcms_reporting_scheduled_exports;

CREATE POLICY awcms_reporting_scheduled_exports_worker_retention_floor
  ON awcms_reporting_scheduled_exports
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_auth_providers_worker_retention_floor
  ON awcms_auth_providers;

CREATE POLICY awcms_auth_providers_worker_retention_floor
  ON awcms_auth_providers
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_seo_redirects_worker_retention_floor
  ON awcms_seo_redirects;

CREATE POLICY awcms_seo_redirects_worker_retention_floor
  ON awcms_seo_redirects
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

DROP POLICY IF EXISTS awcms_tenant_domains_worker_retention_floor
  ON awcms_tenant_domains;

CREATE POLICY awcms_tenant_domains_worker_retention_floor
  ON awcms_tenant_domains
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (deleted_at < now() - interval '180 days');

-- 5. The same for revisions. A policy cannot count rows of its own table
-- (PostgreSQL refuses the recursion), so this is a trigger.
CREATE OR REPLACE FUNCTION awcms_blog_revisions_purge_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN OLD;
  END IF;

  IF OLD.resource_type <> 'post' OR NOT EXISTS (
    SELECT 1 FROM awcms_blog_revisions n
    WHERE n.tenant_id = OLD.tenant_id
      AND n.resource_type = OLD.resource_type
      AND n.resource_id = OLD.resource_id
      AND n.revision_number > OLD.revision_number
    OFFSET 49
  ) THEN
    RAISE EXCEPTION 'the newest 50 revisions of a post, and every revision of a page, are kept'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_blog_revisions_purge_floor
  ON awcms_blog_revisions;

CREATE TRIGGER awcms_blog_revisions_purge_floor
  BEFORE DELETE ON awcms_blog_revisions
  FOR EACH ROW
  EXECUTE FUNCTION awcms_blog_revisions_purge_floor();
