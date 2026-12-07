-- Issue #1745, ADR-0186 section 1-2 (slice S1): a `visibility` class on the
-- media registry, and a `public_url` that exists exactly for public objects.
--
-- ## Why
--
-- `awcms_news_media_objects` had exactly one class of object: public. Every
-- row carried a `public_url NOT NULL` built from the public base URL, and
-- "safe to reference" was a function of `status` alone. An object that must
-- have NO permanent public URL (served only through a short-lived,
-- credential-bearing link) could not be a row of this table.
--
-- ## What this migration does
--
-- 1. `visibility text NOT NULL DEFAULT 'public'`, CHECK in ('public',
--    'private'). Every existing row becomes `public` (a metadata-only change:
--    the table is rewritten by neither the default nor the constraint
--    because PostgreSQL stores a constant default without a rewrite). It is
--    a text class, not a boolean, so a third class is a widened CHECK.
-- 2. `public_url` drops NOT NULL, and ONE CHECK ties it to the class:
--    public => a URL; private => NO URL. A private row carries no URL of any
--    kind: no placeholder that "must not be served", no internal URL a
--    consumer could render by mistake.
--
-- The set-once guard on `visibility` and the rule that a private object is
-- never `attached` arrive in sql/892.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file. RLS FORCE,
-- the tenant_isolation policy and the awcms_worker column grants of sql/041
-- and sql/870 are untouched: this adds a column and two CHECKs and nothing
-- else, and the worker's UPDATE stays limited to (status, updated_at).

ALTER TABLE awcms_news_media_objects
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'public';

ALTER TABLE awcms_news_media_objects
  ALTER COLUMN public_url DROP NOT NULL;

ALTER TABLE awcms_news_media_objects
  DROP CONSTRAINT IF EXISTS awcms_news_media_objects_visibility_check;

ALTER TABLE awcms_news_media_objects
  ADD CONSTRAINT awcms_news_media_objects_visibility_check
  CHECK (visibility IN ('public', 'private'));

ALTER TABLE awcms_news_media_objects
  DROP CONSTRAINT IF EXISTS awcms_news_media_objects_public_url_visibility_check;

ALTER TABLE awcms_news_media_objects
  ADD CONSTRAINT awcms_news_media_objects_public_url_visibility_check
  CHECK (
    (visibility = 'public' AND public_url IS NOT NULL)
    OR
    (visibility = 'private' AND public_url IS NULL)
  );

COMMENT ON COLUMN awcms_news_media_objects.visibility IS
  'ADR-0186: public (served at public_url) or private (no URL; bytes in the private bucket, served only by a bounded presigned GET). Chosen at creation, never changed (sql/892 trigger).';
