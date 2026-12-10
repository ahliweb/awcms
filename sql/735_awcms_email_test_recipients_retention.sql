-- `email` — retention of the test-send recipient allowlist (Issue #1829, owner
-- decision of 2026-12-09, ADR-0179 decision 3 "a dated cut-off only for the
-- transient tables"). Forward-only; `sql/468` and `sql/490` are applied and are
-- NOT edited.
--
-- ## What this adds
--
--   * A purge by age: an allowlist row is removed 180 days after `created_at`
--     by `bun run email:queue:purge` (`awcms_worker`, the module's delegated
--     adopter). An administrator who still wants the address re-adds it; the
--     row holds only a keyed hash and a masked form, never the address, and it
--     authorises nothing by itself (`email.senders.test` and the confirmed,
--     rate-limited test send do).
--   * A DATABASE floor of 30 days (the descriptor's `retentionMinDays`): the
--     worker cannot delete a row younger than that, whatever the job asks for.
--     Two layers, as `sql/379` does for the provider-event quarantine:
--     a RESTRICTIVE policy `FOR DELETE TO awcms_worker` (filters the purge's
--     DELETE silently), and a BEFORE DELETE trigger that refuses, with
--     SQLSTATE 23514, a young row for the worker where the policy is gone.
--     The trigger asks `pg_has_role(current_user, 'awcms_worker', 'USAGE')`
--     (privileges of the role, inherited or not: the same test a policy
--     `TO awcms_worker` applies), so a login that is a MEMBER of the worker role
--     is held to the floor as well, not only the literal role name. A
--     superuser is excluded explicitly (`pg_has_role` is true for it): it is
--     bound by no policy and keeps the maintenance paths a superuser has.
--   * The clock cannot be pushed into the future: a BEFORE INSERT trigger
--     clamps `created_at` to the database clock when a statement names a later
--     one. The retention floor rests on `created_at`; the worker holds no
--     INSERT or UPDATE on the table, so it cannot move the column it is bound
--     by, and the request role (INSERT only, no UPDATE) cannot make a row
--     outlive the window by naming a future time. Back-dating stays allowed on
--     purpose: the upgrade-on-touch of `email-test-recipients-directory.ts`
--     re-inserts a row with its ORIGINAL `created_at`, and an earlier date
--     only makes a row leave sooner.
--
-- ## What this does NOT do
--
--   * It does not restrict the request role: an administrator removes a row of
--     any age with the management route (`sql/490`), and that must keep
--     working, so the delete trigger is keyed on the worker role and its
--     members, not on every role. A deployment that runs the purge as the SAME role as
--     the app has the 30-day floor in the job's own cut-off only.
--   * It does not add a column or change a grant of `awcms_app`.
--
-- ## The worker's grant
--
-- SELECT and DELETE and nothing else: the purge deletes by
-- `id IN (SELECT id ... ORDER BY created_at LIMIT n)`, which reads. No INSERT,
-- no UPDATE, no TRUNCATE. The existing `FOR ALL` tenant-isolation policy binds
-- the worker too (it must set the tenant GUC, `withTenantOrThrow`).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- The purge's own oldest-first scan (`db:fk-index:check` is unaffected: this is
-- not a foreign-key index).
CREATE INDEX IF NOT EXISTS awcms_email_test_recipients_retention_idx
  ON awcms_email_test_recipients (tenant_id, created_at);

-- The clock the floor rests on is never in the future.
CREATE OR REPLACE FUNCTION awcms_email_test_recipients_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.created_at > now() THEN
    NEW.created_at := now();
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_email_test_recipients_stamp
  BEFORE INSERT ON awcms_email_test_recipients
  FOR EACH ROW
  EXECUTE FUNCTION awcms_email_test_recipients_stamp();

GRANT SELECT, DELETE ON awcms_email_test_recipients TO awcms_worker;

-- The role-independent half of the floor: where the restrictive policy below is
-- missing or does not bind, the worker still cannot delete a young row.
CREATE OR REPLACE FUNCTION awcms_email_test_recipients_delete_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF pg_has_role(current_user, 'awcms_worker', 'USAGE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     )
     AND OLD.created_at >= now() - interval '30 days' THEN
    RAISE EXCEPTION 'a test recipient is purged only past its retention window'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

CREATE TRIGGER awcms_email_test_recipients_delete_floor
  BEFORE DELETE ON awcms_email_test_recipients
  FOR EACH ROW
  EXECUTE FUNCTION awcms_email_test_recipients_delete_floor();

DROP POLICY IF EXISTS awcms_email_test_recipients_worker_retention_floor
  ON awcms_email_test_recipients;

CREATE POLICY awcms_email_test_recipients_worker_retention_floor
  ON awcms_email_test_recipients
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (created_at < now() - interval '30 days');

COMMENT ON TABLE awcms_email_test_recipients IS
  'Issues #1521, #1627 and #1829 - the addresses (besides the caller''s own login address) a test email may be sent to, per tenant. Holds a keyed hash and a masked form, never the address. The request role holds SELECT, INSERT and DELETE (no UPDATE); FORCE row level security keeps it to the transaction tenant. Retention: the purge job (awcms_worker) removes a row 180 days after created_at; a RESTRICTIVE policy and a trigger refuse the worker any row younger than 30 days.';
