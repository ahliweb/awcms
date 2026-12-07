-- media_library -- retention of SOFT-DELETED registry rows of
-- `awcms_news_media_objects` (Issue #1819, from the finding of #1691 / PR #1815;
-- owner decision of 7 December 2026, "Purge otomatis 180 hari"): a registry row
-- that was soft-deleted and is NOT referenced any more is hard-deleted 180 days
-- after `deleted_at`. Forward-only; `sql/041`, `sql/137` and `sql/540`/`541` are
-- applied and are NOT edited.
--
-- ## What this adds, and what it deliberately does not
--
-- The purge itself is a new step of the existing job `news-media:reconcile`
-- (runs as `awcms_worker`), registered as a delegated `data_lifecycle` adopter.
-- This migration adds only what the DATABASE must say about that role:
--
--   1. A partial index over the soft-deleted rows (the purge's own path).
--   2. Two reference functions, the ONE place that knows which tables point at a
--      media object (below).
--   3. The worker's UPDATE on the table narrowed from the whole row to the two
--      columns the reconciliation writes, so `deleted_at` (the age every floor
--      rests on) is NOT writable by the role the floor restricts.
--   4. A BEFORE UPDATE guard that bounds the status values the worker may write.
--   5. A RESTRICTIVE per-row DELETE floor for the worker.
--   6. Column-level SELECT for the worker on the few reference columns it did not
--      already read, so the two functions run with the worker's own view.
--
-- The BYTES are not touched here (ADR-0006: no provider call in this path). Once
-- the row is gone the object in R2 has no registry row, and the existing
-- reconciliation treats exactly that as an orphan-in-R2 and deletes it after its
-- own grace period (`NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS`, minimum 30 days).
--
-- ## "Referenced" -- one definition, two enforcement points
--
-- Nothing in the schema forces a consumer to declare that it points at a media
-- object: only `awcms_news_portal_ad_placements.media_object_id` is a foreign key
-- (the hard guard the administrator's manual purge already leans on). Every other
-- consumer stores the id as a plain uuid column or inside a jsonb document, so
-- the purge cannot rely on `23503`. Two functions say, in one place each, where
-- the references are:
--
--   * `awcms_media_object_has_column_reference(tenant, media)`: the uuid columns
--     (blog posts and pages, institution logos, seo settings, site profile,
--     social publications, ad placements). Cheap, so it is ALSO the reference
--     half of the DELETE floor below: a worker that bypasses the job still cannot
--     delete a row one of these points at.
--   * `awcms_media_registry_document_referenced_ids(tenant)`: which of the
--     tenant's eligible rows (soft-deleted for 180 days) are mentioned inside a
--     jsonb document (blog bodies, homepage sections, blog settings, theme
--     config versions). One pass over those documents per call, so it is the
--     job's concern and NOT part of the per-row floor (a per-row scan of every
--     post body would make a floored DELETE unusable).
--
-- Both are SECURITY INVOKER: they run with the caller's own privileges and its
-- tenant-isolation view, so the worker needs (and gets, below) SELECT on exactly
-- the columns they read. EXECUTE goes to `awcms_worker` (the scheduled job) and
-- to `awcms_app`: a single-role deployment (no WORKER_DATABASE_URL) runs the same
-- job as the runtime role, which is NOT bound by the floor, so for it the
-- purge's own SQL is the only reference check and must be callable. Revisions, live theme preview sessions and legacy ad
-- image URLs are NOT consulted, and the README says why. A new column or
-- document that stores a media id MUST be added to the function and to
-- `tests/media-registry-reference-catalogue.test.ts`, which fails when a
-- migration introduces one that neither names.
--
-- ## The floor rests on a column the worker cannot write
--
-- `sql/041` gave `awcms_worker` a table-level UPDATE. A floor on `deleted_at`
-- under that grant could be defeated by the role it restricts: back-date the
-- row, then delete it. The UPDATE is revoked and re-granted on exactly the
-- columns `markNewsMediaObjectFailed` writes (`status`, `updated_at`);
-- `deleted_at`, `created_at`, `tenant_id` and `id` are not among them. A REVOKE
-- only removes a privilege granted BY THE SAME GRANTOR (sql/304):
-- `security:readiness` asks the catalogue afterwards and fails the deploy if
-- this was a no-op.
--
-- ## What the worker may still write, and the bound on the value
--
-- `status`: only `pending_upload` or `uploaded` -> `failed`, on a row that is not
-- soft-deleted (the TTL claim of the reconciliation). A verified or attached
-- object can never be turned into a `failed` one by this role, which is what
-- keeps the second DELETE branch below (a `failed` row is hard-deleted by the
-- TTL cleanup) from being a way to remove a live object.
--
-- The guard binds `awcms_worker` only (`current_user`), as the sibling guards do
-- (sql/392, sql/610): the application's own transitions run as `awcms_app`.
--
-- ## The DELETE floor
--
-- Two rows may be deleted by the worker, and only these:
--
--   * a soft-deleted row more than 180 days past `deleted_at` that no uuid
--     column references, on the DATABASE clock (the retention);
--   * a `failed`, not-soft-deleted row (an upload session that never completed:
--     the existing TTL cleanup, which has no age of its own in SQL because the
--     TTL is an operator setting).
--
-- Restrictive policies are ANDed with the permissive tenant-isolation policy, so
-- the worker is still confined to its tenant and a later PERMISSIVE policy cannot
-- widen the floor. `awcms_app` is not bound by it (the manual purge,
-- `media.purge`, stays as it was: an administrator's explicit decision about ONE
-- object, refused by the foreign key while an ad placement holds it).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. The purge's own path: oldest soft-deleted rows first, per tenant.
CREATE INDEX IF NOT EXISTS awcms_news_media_objects_soft_deleted_idx
  ON awcms_news_media_objects (tenant_id, deleted_at, id)
  WHERE deleted_at IS NOT NULL;

-- 2a. Reference columns the worker could not read before. Column-only,
--     read-only; the rows stay confined by the tables' tenant-isolation policy.
GRANT SELECT (tenant_id, default_social_media_id, feed_logo_media_id,
              organization_logo_media_id)
  ON awcms_seo_tenant_settings TO awcms_worker;

GRANT SELECT (tenant_id, logo_media_id, favicon_media_id)
  ON awcms_site_profile TO awcms_worker;

GRANT SELECT (tenant_id, config)
  ON awcms_theming_config_versions TO awcms_worker;

GRANT SELECT (tenant_id, config_json)
  ON awcms_news_portal_homepage_sections TO awcms_worker;

-- 2b. Where the uuid columns are. Every table named here is one the worker can
--     read (table-level SELECT from an earlier migration, or the column grants
--     above).
CREATE OR REPLACE FUNCTION awcms_media_object_has_column_reference(
  p_tenant_id uuid,
  p_media_object_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
           SELECT 1 FROM awcms_news_portal_ad_placements r
           WHERE r.tenant_id = p_tenant_id
             AND r.media_object_id = p_media_object_id)
      OR EXISTS (
           SELECT 1 FROM awcms_blog_posts r
           WHERE r.tenant_id = p_tenant_id
             AND (r.featured_media_id = p_media_object_id
                  OR r.seo_image_media_id = p_media_object_id))
      OR EXISTS (
           SELECT 1 FROM awcms_blog_pages r
           WHERE r.tenant_id = p_tenant_id
             AND r.featured_media_id = p_media_object_id)
      OR EXISTS (
           SELECT 1 FROM awcms_blog_institutions r
           WHERE r.tenant_id = p_tenant_id
             AND r.logo_media_id = p_media_object_id)
      OR EXISTS (
           SELECT 1 FROM awcms_seo_tenant_settings r
           WHERE r.tenant_id = p_tenant_id
             AND (r.default_social_media_id = p_media_object_id
                  OR r.feed_logo_media_id = p_media_object_id
                  OR r.organization_logo_media_id = p_media_object_id))
      OR EXISTS (
           SELECT 1 FROM awcms_site_profile r
           WHERE r.tenant_id = p_tenant_id
             AND (r.logo_media_id = p_media_object_id
                  OR r.favicon_media_id = p_media_object_id))
      OR EXISTS (
           SELECT 1 FROM awcms_social_publications r
           WHERE r.tenant_id = p_tenant_id
             AND r.media_object_id = p_media_object_id)
$function$;

COMMENT ON FUNCTION awcms_media_object_has_column_reference(uuid, uuid) IS
  'Issue #1819 - true when any uuid column of the tenant (ad placements, blog posts/pages/institutions, seo settings, site profile, social publications) points at the media object. SECURITY INVOKER: it reads with the caller''s own view. The reference half of the awcms_worker DELETE floor on awcms_news_media_objects. Pinned exactly by security:readiness; a new reference column must be added here.';

REVOKE ALL ON FUNCTION awcms_media_object_has_column_reference(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_media_object_has_column_reference(uuid, uuid)
  TO awcms_worker, awcms_app;

-- 2c. Which eligible rows a jsonb document mentions. Every uuid-shaped token of
--     each document is extracted ONCE (not once per candidate) and compared with
--     the tenant's rows that have been soft-deleted for 180 days. Every post,
--     page, section, settings row and config version counts, whatever its state:
--     fail-closed.
CREATE OR REPLACE FUNCTION awcms_media_registry_document_referenced_ids(
  p_tenant_id uuid
)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  WITH eligible AS (
    SELECT m.id
    FROM awcms_news_media_objects m
    WHERE m.tenant_id = p_tenant_id
      AND m.deleted_at IS NOT NULL
      AND m.deleted_at < now() - interval '180 days'
  ), mentions AS MATERIALIZED (
    SELECT lower(g[1]) AS ref
    FROM awcms_blog_posts d
    CROSS JOIN LATERAL regexp_matches(
      coalesce(d.content_json::text, '') || ' ' || coalesce(d.body_portable_text::text, ''),
      '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi'
    ) AS g
    WHERE d.tenant_id = p_tenant_id
    UNION ALL
    SELECT lower(g[1])
    FROM awcms_blog_pages d
    CROSS JOIN LATERAL regexp_matches(
      coalesce(d.content_json::text, '') || ' ' || coalesce(d.body_portable_text::text, ''),
      '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi'
    ) AS g
    WHERE d.tenant_id = p_tenant_id
    UNION ALL
    SELECT lower(g[1])
    FROM awcms_news_portal_homepage_sections d
    CROSS JOIN LATERAL regexp_matches(
      d.config_json::text,
      '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi'
    ) AS g
    WHERE d.tenant_id = p_tenant_id
    UNION ALL
    SELECT lower(g[1])
    FROM awcms_blog_settings d
    CROSS JOIN LATERAL regexp_matches(
      d.settings::text,
      '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi'
    ) AS g
    WHERE d.tenant_id = p_tenant_id
    UNION ALL
    SELECT lower(g[1])
    FROM awcms_theming_config_versions d
    CROSS JOIN LATERAL regexp_matches(
      d.config::text,
      '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi'
    ) AS g
    WHERE d.tenant_id = p_tenant_id
  )
  SELECT e.id
  FROM eligible e
  WHERE e.id::text IN (SELECT ref FROM mentions)
$function$;

COMMENT ON FUNCTION awcms_media_registry_document_referenced_ids(uuid) IS
  'Issue #1819 - the tenant''s media objects that have been soft-deleted for 180 days AND are mentioned inside a jsonb document (blog post/page bodies, homepage sections, blog settings, theme config versions). SECURITY INVOKER; one scan of those documents per call, so it belongs to the purge job and not to the per-row DELETE floor. Pinned exactly by security:readiness; a new document that stores a media id must be added here.';

REVOKE ALL ON FUNCTION awcms_media_registry_document_referenced_ids(uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_media_registry_document_referenced_ids(uuid)
  TO awcms_worker, awcms_app;

-- 3. The worker's UPDATE narrowed to the columns the reconciliation writes.
REVOKE UPDATE ON awcms_news_media_objects FROM awcms_worker;

GRANT UPDATE (status, updated_at) ON awcms_news_media_objects TO awcms_worker;

-- 4. The VALUE bound: the only status transition the worker may make.
CREATE OR REPLACE FUNCTION awcms_news_media_objects_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       NEW.status = 'failed'
       AND OLD.status IN ('pending_upload', 'uploaded')
       AND OLD.deleted_at IS NULL
     ) THEN
    RAISE EXCEPTION 'the media reconciliation may only fail an upload session that never completed'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_news_media_objects_worker_guard
  ON awcms_news_media_objects;

CREATE TRIGGER awcms_news_media_objects_worker_guard
  BEFORE UPDATE ON awcms_news_media_objects
  FOR EACH ROW
  EXECUTE FUNCTION awcms_news_media_objects_worker_guard();

COMMENT ON FUNCTION awcms_news_media_objects_worker_guard() IS
  'Issue #1819 - for awcms_worker ONLY: status may only move pending_upload/uploaded -> failed on a row that is not soft-deleted. Keeps the failed-row DELETE branch from reaching a live object. Pinned exactly by security:readiness.';

-- 5. The worker's DELETE, bounded per row.
DROP POLICY IF EXISTS awcms_news_media_objects_worker_retention_floor
  ON awcms_news_media_objects;

CREATE POLICY awcms_news_media_objects_worker_retention_floor
  ON awcms_news_media_objects
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    (
      deleted_at IS NOT NULL
      AND deleted_at < now() - interval '180 days'
      AND NOT awcms_media_object_has_column_reference(tenant_id, id)
    )
    OR (status = 'failed' AND deleted_at IS NULL)
  );
