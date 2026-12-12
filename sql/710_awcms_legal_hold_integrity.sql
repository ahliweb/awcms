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
--   1. DELETE is revoked from `awcms_app` (a privilege: it does not bind the
--      table owner or a superuser).
--   2. Three row triggers bind EVERY role, the owner and a superuser included
--      (all fire under the default `session_replication_role = origin`; the
--      operator path `session_replication_role = replica` is the one deliberate
--      way around them, as for every guard in this repo):
--        * BEFORE DELETE refuses outright. A hold is released, never erased: the
--          row is the evidence that it existed (precedent: sql/252).
--        * BEFORE INSERT: a hold is born `active`, with the release columns
--          empty, and `created_at`/`updated_at` are stamped by the database
--          clock (`clock_timestamp()`), never a value the writer chose.
--        * BEFORE UPDATE turns the table into a state machine:
--            - a `released` hold is final: no column of it changes, so it can
--              never be revived and its release stamp can never be rewritten;
--            - an `active` hold moves to `released` and nowhere else, changing
--              ONLY the release stamp (`status`, `released_by`, `released_at`,
--              `release_reason`) and `updated_at`; every other column, notably
--              `descriptor_key`, `starts_at`, `ends_at` (the scope and the
--              clock) and `tenant_id`, is byte-identical to before;
--            - the release needs `released_by` and `release_reason`, and
--              `released_at` is STAMPED by the database clock
--              (`clock_timestamp()`, the pattern of the `completed_at` stamp,
--              sql/755): the value the writer sent is ignored, so a release can
--              be neither back-dated nor future-dated;
--            - an `active` hold that stays active may change `updated_at` and
--              nothing else.
--
-- Extending a hold is therefore "create the new hold FIRST, then release the
-- old one": there is no edit of `ends_at`, and releasing first would leave a
-- window in which the data is not frozen.
--
-- Every function is SECURITY INVOKER (it must see the session role, not an
-- owner) with a pinned `search_path` and no unqualified relation: it reads only
-- OLD/NEW. `security:readiness` pins their exact bodies, the table's exact
-- trigger set and the `awcms_app` grant matrix, and probes all of it in a
-- rolled-back transaction as `awcms_app`.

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
    IF NEW.released_by IS NULL OR NEW.release_reason IS NULL THEN
      RAISE EXCEPTION
        'awcms_data_lifecycle: releasing a legal hold needs released_by and release_reason (hold %)',
        OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF (to_jsonb(NEW) - release_stamp) IS DISTINCT FROM (to_jsonb(OLD) - release_stamp) THEN
      RAISE EXCEPTION
        'awcms_data_lifecycle: releasing a legal hold may change only its release stamp (hold %)',
        OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.released_at := clock_timestamp();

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

CREATE OR REPLACE FUNCTION awcms_data_lifecycle_legal_hold_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status <> 'active'
     OR NEW.released_by IS NOT NULL
     OR NEW.released_at IS NOT NULL
     OR NEW.release_reason IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_data_lifecycle: a legal hold is created active with no release stamp'
      USING ERRCODE = '55000';
  END IF;

  NEW.created_at := clock_timestamp();
  NEW.updated_at := NEW.created_at;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION awcms_data_lifecycle_legal_hold_no_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION
    'awcms_data_lifecycle: a legal hold is released, never deleted (hold %)', OLD.id
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS awcms_data_lifecycle_legal_hold_guard
  ON awcms_data_lifecycle_legal_holds;
CREATE TRIGGER awcms_data_lifecycle_legal_hold_guard
  BEFORE UPDATE ON awcms_data_lifecycle_legal_holds
  FOR EACH ROW EXECUTE FUNCTION awcms_data_lifecycle_legal_hold_guard();

DROP TRIGGER IF EXISTS awcms_data_lifecycle_legal_hold_insert_guard
  ON awcms_data_lifecycle_legal_holds;
CREATE TRIGGER awcms_data_lifecycle_legal_hold_insert_guard
  BEFORE INSERT ON awcms_data_lifecycle_legal_holds
  FOR EACH ROW EXECUTE FUNCTION awcms_data_lifecycle_legal_hold_insert_guard();

DROP TRIGGER IF EXISTS awcms_data_lifecycle_legal_hold_no_delete
  ON awcms_data_lifecycle_legal_holds;
CREATE TRIGGER awcms_data_lifecycle_legal_hold_no_delete
  BEFORE DELETE ON awcms_data_lifecycle_legal_holds
  FOR EACH ROW EXECUTE FUNCTION awcms_data_lifecycle_legal_hold_no_delete();
