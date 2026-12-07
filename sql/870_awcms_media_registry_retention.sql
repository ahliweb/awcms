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
--   6. The tombstone table (key, tenant, purge instant) that gives the bytes
--      their 30 days, with its own DELETE floor and a column-limited INSERT.
--   7. Column-level SELECT for the worker on the few reference columns it did not
--      already read, so the two functions run with the worker's own view, and
--      partial indexes on the reference columns that had none.
--
-- The BYTES are not touched here (ADR-0006: no provider call in this path), and
-- they are NOT left to the existing orphan-in-R2 rule alone. That rule ages an
-- orphan by the object's own `lastModified`, and an object whose row has just
-- been purged is by definition more than 180 days old, so the R2 step of the
-- SAME run would delete its bytes at once. A restore of a database backup taken
-- before the purge would then bring the row back without its object. Section 6
-- therefore records every purged `object_key` with the instant it was purged
-- (`awcms_news_media_purge_tombstones`), and the R2 step refuses to delete a key
-- purged less than 30 days ago. The window is real: the clock is the purge, not
-- the object.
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

-- 1b. The column function asks "does ANY row of this tenant point at this id" for
--     every candidate. Without an index each question is a scan of the tenant's
--     posts, pages, institutions and publications. Partial (NOT NULL only): most
--     rows reference nothing, and the index stays small. The ad placements
--     already have one (sql/045); the seo settings and site profile are one row
--     per tenant. Not CONCURRENTLY (the runner wraps the file in a transaction,
--     as sql/143 explains): each build takes a SHARE lock, so writers of that
--     table wait for it. Deploy note: on a tenant base with millions of posts,
--     deploy in a quiet window; the runner's `lock_timeout` makes it fail fast
--     and leaves the site up.
CREATE INDEX IF NOT EXISTS awcms_blog_posts_featured_media_idx
  ON awcms_blog_posts (tenant_id, featured_media_id)
  WHERE featured_media_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_blog_posts_seo_image_media_idx
  ON awcms_blog_posts (tenant_id, seo_image_media_id)
  WHERE seo_image_media_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_blog_pages_featured_media_idx
  ON awcms_blog_pages (tenant_id, featured_media_id)
  WHERE featured_media_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_blog_institutions_logo_media_idx
  ON awcms_blog_institutions (tenant_id, logo_media_id)
  WHERE logo_media_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_social_publications_media_object_idx
  ON awcms_social_publications (tenant_id, media_object_id)
  WHERE media_object_id IS NOT NULL;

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

-- The legacy advertisement image is a URL, matched against `public_url`. The
-- worker already reads this table whole (`blog:ads:ingest`, sql/079). NOTE: the
-- document function below names `awcms_blog_ads`; a migration that drops that
-- table (the retirement ADR-0044 section 4 plans) must replace the function in the
-- same file, or the purge fails at its first call (a function body is not a
-- dependency PostgreSQL tracks).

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

-- 2c. Which eligible rows a jsonb document mentions, or a legacy advertisement
--     shows by URL. The cutoff is an ARGUMENT, taken ONCE per tenant by the
--     purge and handed to this function and to every delete pass: a row that
--     crosses 180 days while the scan runs is not "eligible" for the scan, and
--     must not become deletable by a later pass that used a newer clock (that
--     would let a row that was never scanned be deleted although a document
--     still mentions it). Every uuid-shaped token of each document is extracted
--     ONCE (not once per candidate). Every post, page, section, settings row and
--     config version counts, whatever its state: fail-closed. The legacy
--     advertisement table stores the image as a URL: a row whose `image_url` is
--     the registry row's `public_url` holds it back too.
CREATE OR REPLACE FUNCTION awcms_media_registry_document_referenced_ids(
  p_tenant_id uuid,
  p_cutoff timestamptz
)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  WITH eligible AS (
    SELECT m.id, m.public_url
    FROM awcms_news_media_objects m
    WHERE m.tenant_id = p_tenant_id
      AND m.deleted_at IS NOT NULL
      AND m.deleted_at < p_cutoff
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
     OR EXISTS (
          SELECT 1 FROM awcms_blog_ads a
          WHERE a.tenant_id = p_tenant_id AND a.image_url = e.public_url)
$function$;

COMMENT ON FUNCTION awcms_media_registry_document_referenced_ids(uuid, timestamptz) IS
  'Issue #1819 - the tenant''s media objects soft-deleted before p_cutoff AND mentioned inside a jsonb document (blog post/page bodies, homepage sections, blog settings, theme config versions) or shown by URL by a legacy advertisement. SECURITY INVOKER; the cutoff is taken once per tenant by the purge and shared with every delete pass; one scan of the documents per call, so it belongs to the purge job and not to the per-row DELETE floor. Pinned exactly by security:readiness; a new document that stores a media id must be added here.';

REVOKE ALL ON FUNCTION awcms_media_registry_document_referenced_ids(uuid, timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_media_registry_document_referenced_ids(uuid, timestamptz)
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

-- 6. The bytes' 30 days. One row per purged registry row: the object key (which
--    carries the tenant and a uuid, no person) and the instant it was purged.
--    The R2 step of `news-media:reconcile` refuses to delete a key whose
--    tombstone is younger than 30 days; the job's own tombstone sweep removes it
--    after that. A tombstone is written in the SAME statement that deletes the
--    row (a data-modifying CTE), so a row cannot be purged without one.
CREATE TABLE IF NOT EXISTS awcms_news_media_purge_tombstones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  object_key text NOT NULL,
  purged_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_news_media_purge_tombstones_key_len_check
    CHECK (char_length(object_key) BETWEEN 1 AND 1024)
);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_news_media_purge_tombstones_key_idx
  ON awcms_news_media_purge_tombstones (tenant_id, object_key);

-- The sweep's path: oldest tombstones first, per tenant.
CREATE INDEX IF NOT EXISTS awcms_news_media_purge_tombstones_age_idx
  ON awcms_news_media_purge_tombstones (tenant_id, purged_at, id);

ALTER TABLE awcms_news_media_purge_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_news_media_purge_tombstones FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_news_media_purge_tombstones_tenant_isolation
  ON awcms_news_media_purge_tombstones;

CREATE POLICY awcms_news_media_purge_tombstones_tenant_isolation
  ON awcms_news_media_purge_tombstones
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- The worker: SELECT (the R2 step's question, and ON CONFLICT), INSERT of the
-- key and the tenant ONLY (`purged_at` takes its default, so the worker cannot
-- date a tombstone: a future date would make it undeletable under the floor
-- below, an old one would shorten the bytes' window), DELETE (the sweep). No
-- UPDATE: a tombstone is never edited.
REVOKE ALL ON awcms_news_media_purge_tombstones FROM awcms_worker;
GRANT SELECT, DELETE ON awcms_news_media_purge_tombstones TO awcms_worker;
GRANT INSERT (tenant_id, object_key)
  ON awcms_news_media_purge_tombstones TO awcms_worker;

-- The worker's DELETE, bounded per row: a tombstone younger than 30 days is the
-- bytes' protection and is not the worker's to remove. `purged_at` is not
-- writable by the worker (no UPDATE, no INSERT column grant).
DROP POLICY IF EXISTS awcms_news_media_purge_tombstones_worker_floor
  ON awcms_news_media_purge_tombstones;

CREATE POLICY awcms_news_media_purge_tombstones_worker_floor
  ON awcms_news_media_purge_tombstones
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (purged_at < now() - interval '30 days');
