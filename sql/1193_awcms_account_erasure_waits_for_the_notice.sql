-- data_lifecycle -- the erasure of an account that a retention proposal asks for waits for
-- the notice (Issue #2405, ADR-0184). Forward-only.
--
-- A proposal of the retention sweep (`sql/881`) can be completed only when
-- `awcms_data_lifecycle_erasure_notices` says for this deactivation:
--
--   * the notice before was queued at least 72 hours ago, or the person could not be told
--     and still cannot; and
--   * the notice after was recorded in this transaction.
--
-- The rule stands in the database because the approval of an older release does not know
-- the notices: it fails here and erases nothing. A request of the person herself
-- (`origin = 'manual'`) is no automatic erasure and needs no notice.
--
-- The rule guards the approval. The erasure itself is written by `awcms_app` right after
-- it, in the same transaction, on tables that role writes every day; no floor stands there.
--
-- To undo: drop the trigger in a new migration.
CREATE OR REPLACE FUNCTION awcms_subject_requests_erasure_notice_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.origin = 'retention_sweep' AND NEW.status <> 'pending_approval' THEN
      RAISE EXCEPTION 'a retention proposal starts pending' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  IF OLD.origin <> 'retention_sweep' THEN
    RETURN NEW;
  END IF;

  -- Otherwise a proposal could become a request of a person, or be about somebody else.
  IF NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.subject_tenant_user_id IS DISTINCT FROM OLD.subject_tenant_user_id THEN
    RAISE EXCEPTION 'the origin and the subject of a retention proposal do not change'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'completed' AND OLD.status <> 'completed'
     AND NOT EXISTS (
       SELECT 1
       FROM awcms_data_lifecycle_erasure_notices n
       JOIN awcms_tenant_users tu
         ON tu.tenant_id = n.tenant_id AND tu.id = n.tenant_user_id
        AND tu.deactivated_at = n.episode_started_at
       WHERE n.tenant_id = NEW.tenant_id
         AND n.tenant_user_id = NEW.subject_tenant_user_id
         AND n.after_recorded_at = now()
         AND CASE WHEN n.before_outcome = 'queued'
                  THEN n.before_recorded_at <= now() - interval '72 hours'
                  ELSE n.after_outcome <> 'queued' END
     ) THEN
    RAISE EXCEPTION 'awcms_data_lifecycle: ERASURE_NOTICE_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION awcms_subject_requests_erasure_notice_guard() IS
  'Issue #2405. Refuses to complete a retention proposal unless the holder of the account was told 72 hours before, or cannot be told, and the notice after was recorded in this transaction. Runs as the caller.';

DROP TRIGGER IF EXISTS awcms_subject_requests_erasure_notice_guard
  ON awcms_subject_requests;
CREATE TRIGGER awcms_subject_requests_erasure_notice_guard
  BEFORE INSERT OR UPDATE ON awcms_subject_requests
  FOR EACH ROW EXECUTE FUNCTION awcms_subject_requests_erasure_notice_guard();
