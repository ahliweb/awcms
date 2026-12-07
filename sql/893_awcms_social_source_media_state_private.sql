-- Issue #1745, ADR-0186 section 7 (slice S1, follow-up of the review): the
-- social dispatcher's dispatch-time media re-check refuses a PRIVATE object.
--
-- `awcms_social_source_media_state` (sql/386) answers "may this media object
-- STILL be published under the tenant's name?" from `status`, rights and
-- copyright only. A private object cannot be enqueued for a social publication
-- (creation goes through the media port, which never resolves one), but the
-- re-check is the second layer and must not depend on that. It now answers
-- `MEDIA_UNAVAILABLE` for any object whose visibility is not `public`.
--
-- Everything else is preserved: SECURITY DEFINER, `search_path = public,
-- pg_temp`, STABLE, the tenant binding, the owner `awcms_social_source_check`
-- and the EXECUTE grant (CREATE OR REPLACE keeps owner and privileges). The
-- owner is a NOLOGIN role with column-only SELECT, so it also needs the one new
-- column. Pinned exactly by security:readiness.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

GRANT SELECT (visibility) ON awcms_news_media_objects
  TO awcms_social_source_check;

CREATE OR REPLACE FUNCTION awcms_social_source_media_state(
  p_tenant_id uuid,
  p_media_object_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_status text;
  v_visibility text;
  v_rights text;
  v_copyright text;
BEGIN
  IF p_tenant_id IS NULL OR p_media_object_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_social_source_media_state: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  SELECT m.status, m.visibility, m.rights_verification_status, m.copyright_status
    INTO v_status, v_visibility, v_rights, v_copyright
  FROM awcms_news_media_objects AS m
  WHERE m.tenant_id = p_tenant_id
    AND m.id = p_media_object_id
    AND m.deleted_at IS NULL;

  IF NOT FOUND OR v_status IS NULL
     OR v_status NOT IN ('verified', 'attached')
     OR v_visibility IS DISTINCT FROM 'public' THEN
    RETURN 'MEDIA_UNAVAILABLE';
  END IF;

  IF v_rights IS DISTINCT FROM 'verified'
     OR v_copyright IS NULL
     OR v_copyright NOT IN (
       'owned', 'licensed', 'public_domain', 'permission_granted', 'fair_use'
     ) THEN
    RETURN 'MEDIA_RIGHTS_REVOKED';
  END IF;

  RETURN 'AVAILABLE';
END;
$function$;

COMMENT ON FUNCTION awcms_social_source_media_state(uuid, uuid) IS
  'Issue #1145 / ADR-0157 L8, ADR-0186. Dispatch-time re-check of a social publication''s media object: MEDIA_UNAVAILABLE when the object of the transaction tenant is missing, soft-deleted, not verified/attached, or PRIVATE; MEDIA_RIGHTS_REVOKED when its rights are no longer verified or its copyright status is unknown; AVAILABLE otherwise (fair_use accepted, as at enqueue). Returns one code, never a row. Raises 42501 when the tenant argument is not app.current_tenant_id. Owner awcms_social_source_check (column SELECT only); EXECUTE for awcms_social_dispatch only.';
