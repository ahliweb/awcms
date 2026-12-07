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
