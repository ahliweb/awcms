-- Issue #1745, ADR-0186 section 4 (slice S1): visibility is set once, and a
-- private object is never `attached`.
--
-- ## Set once
--
-- `visibility` is chosen when the upload session creates the row and cannot
-- change afterwards. Making a private object public needs a copy into the
-- public bucket and a new row; making a public object private cannot recall
-- URLs already served or cached. Both are a NEW object, never a flag flip.
-- The trigger refuses any UPDATE that changes the column, for every role
-- (the application role included; there is no administrative override).
--
-- `BEFORE UPDATE OF visibility` fires only for statements that name the
-- column, and the function additionally compares OLD and NEW, so an UPDATE
-- that lists the column but writes the same value is allowed.
--
-- ## A private object is never `attached`
--
-- `owner_consistency_check` (sql/041) ties `attached` to a public consumer
-- (an owning resource). A private object has none, so even a buggy consumer
-- cannot attach one: `visibility = 'public' OR status <> 'attached'`.
--
-- Existing rows are all `public` (sql/890), so adding the CHECK validates
-- trivially.
--
-- ## PREREQUISITE for a downstream database that applied the downstream pair
--
-- A database that already ran the downstream files (renamed 880 -> 890 and 881
-- -> 891 in its ledger) may hold `private` rows. This migration's
-- `private_not_attached` CHECK validates every row, so it FAILS (and the whole
-- migration rolls back) if any row is `private` AND `attached`. Before applying
-- it, that count MUST be 0:
--
--   SELECT count(*) FROM awcms_news_media_objects
--   WHERE visibility = 'private' AND status = 'attached';
--
-- (The downstream schema forbids no such row, but a private object has no
-- owning public consumer, so none is expected. If one exists, detach or delete
-- it first; do not weaken the CHECK.)

CREATE OR REPLACE FUNCTION awcms_news_media_objects_visibility_set_once_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.visibility IS DISTINCT FROM OLD.visibility THEN
    RAISE EXCEPTION 'the visibility of a media object is set once at creation; create a new object instead'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_news_media_objects_visibility_set_once
  ON awcms_news_media_objects;

CREATE TRIGGER awcms_news_media_objects_visibility_set_once
  BEFORE UPDATE OF visibility ON awcms_news_media_objects
  FOR EACH ROW
  EXECUTE FUNCTION awcms_news_media_objects_visibility_set_once_guard();

COMMENT ON FUNCTION awcms_news_media_objects_visibility_set_once_guard() IS
  'ADR-0186 section 4: refuses any change of awcms_news_media_objects.visibility. Pinned exactly by security:readiness.';

ALTER TABLE awcms_news_media_objects
  DROP CONSTRAINT IF EXISTS awcms_news_media_objects_private_not_attached_check;

ALTER TABLE awcms_news_media_objects
  ADD CONSTRAINT awcms_news_media_objects_private_not_attached_check
  CHECK (visibility = 'public' OR status <> 'attached');

-- ## Reconciling 891 with ADR-0186 (the sql/152 precedent)
--
-- sql/891 is byte-identical to the downstream file, whose catalogue
-- description says the permission issues a URL for "a media object (public or
-- private)". ADR-0186 section 6 mints links for PRIVATE objects only (a public
-- object answers 409 MEDIA_NOT_PRIVATE). `ON CONFLICT DO NOTHING` writes a
-- description exactly once, so the catalogue row is resynced here, in the
-- migration that is the reason it changed, to match `module.ts`
-- (`tests/integration/permission-catalogue-parity` reports
-- `mismatched_description` otherwise).
UPDATE awcms_permissions
SET description = 'Mint a short-lived link to the bytes of a private media object'
WHERE module_key = 'media_library'
  AND activity_code = 'media'
  AND action = 'download';

-- The column documentation sql/890 (byte-identical to the downstream file) does
-- not carry.
COMMENT ON COLUMN awcms_news_media_objects.visibility IS
  'ADR-0186: public (served at public_url) or private (no URL; bytes in the private bucket, served only by a bounded presigned GET). Chosen at creation, never changed (trigger below).';
