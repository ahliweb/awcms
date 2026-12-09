-- #1918 (hardening found by the independent audit of PR #1917, MEDIUM-2; a gate
-- for ADR-0185 S5). `awcms_data_lifecycle_legal_holds` is the one table every
-- purge and anonymisation path consults to decide "is this data frozen?". The
-- runtime role `awcms_app` held SELECT, INSERT, UPDATE and DELETE on it and no
-- trigger stood in the way, so a compromised application session could erase a
-- hold without a trace (the audit saw a held workflow instance go from 0 to 1
-- purge candidates) or quietly rewrite one: move `descriptor_key` so it no
-- longer names the data it was placed on, or pull `ends_at` into the past.
-- That makes the floor of every purge rest on a row the role it restrains can
-- write, which ADR-0185 section 3 forbids.
--
-- The application only ever INSERTs a hold and releases it
-- (`legal-hold-service.ts`: INSERT ... active, UPDATE ... released), so:
--
--   1. DELETE is revoked from `awcms_app`. A hold is released, never erased: the
--      row is the evidence that it existed.
--   2. A BEFORE UPDATE trigger turns the table into a state machine that binds
--      EVERY role (the owner included), so it still holds on a single-role
--      deployment where the REVOKE does not bind:
--        * a `released` hold is final: no column of it changes, so it can never
--          be revived and its release stamp can never be rewritten;
--        * an `active` hold moves to `released` and nowhere else, changing ONLY
--          the release stamp (`status`, `released_by`, `released_at`,
--          `release_reason`) and `updated_at`; every other column, notably
--          `descriptor_key`, `starts_at` and `ends_at` (the scope and the
--          clock) and `tenant_id`, is byte-identical to before;
--        * the release stamp is complete, and `released_at` is the database
--          clock (`now()`), never a value the writer chose;
--        * an `active` hold that stays active may change `updated_at` and
--          nothing else.
--
-- The function is SECURITY INVOKER (it must see the session role, not an owner)
-- with a pinned `search_path` and no unqualified relation: it reads only OLD/NEW.
-- `security:readiness` pins its exact body, the trigger's shape, the `awcms_app`
-- grant matrix and probes all of it in a rolled-back transaction as `awcms_app`.

REVOKE DELETE ON awcms_data_lifecycle_legal_holds FROM awcms_app;

CREATE OR REPLACE FUNCTION awcms_data_lifecycle_legal_hold_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  release_stamp text[] := ARRAY[
    'status', 'released_by', 'released_at', 'release_reason', 'updated_at'];
BEGIN
  IF OLD.status = 'released' THEN
    RAISE EXCEPTION
      'awcms_data_lifecycle: a released legal hold is final and cannot be changed (hold %)',
      OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'released' THEN
    IF NEW.released_by IS NULL
       OR NEW.release_reason IS NULL
       OR NEW.released_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION
        'awcms_data_lifecycle: releasing a legal hold needs released_by, release_reason and released_at = now() (hold %)',
        OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF (to_jsonb(NEW) - release_stamp) IS DISTINCT FROM (to_jsonb(OLD) - release_stamp) THEN
      RAISE EXCEPTION
        'awcms_data_lifecycle: releasing a legal hold may change only its release stamp (hold %)',
        OLD.id
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.status <> 'active'
     OR (to_jsonb(NEW) - 'updated_at'::text) IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at'::text) THEN
    RAISE EXCEPTION
      'awcms_data_lifecycle: an active legal hold keeps its scope and clock; it can only be released (hold %)',
      OLD.id
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_data_lifecycle_legal_hold_guard
  ON awcms_data_lifecycle_legal_holds;
CREATE TRIGGER awcms_data_lifecycle_legal_hold_guard
  BEFORE UPDATE ON awcms_data_lifecycle_legal_holds
  FOR EACH ROW EXECUTE FUNCTION awcms_data_lifecycle_legal_hold_guard();
