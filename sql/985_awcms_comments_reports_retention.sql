-- comments -- retention of `awcms_comments_reports` (Issue #1933, sub-issue of
-- epic #1397 and #1690; owner decisions of 9 December 2026, class "Telemetri":
-- the reporter's address hash is anonymised and the free text `detail` is
-- emptied 90 days after the report was RESOLVED, the row is deleted 13 months
-- (395 days) after it was resolved). A report that is still `open` is never
-- touched, whatever its age. Forward-only; `sql/066` is applied and is NOT
-- edited.
--
-- ## The clock
--
-- The table had no resolution timestamp (only `status` and `created_at`), so
-- "after it was resolved" could not be computed. `resolved_at` is that clock. It
-- is derived by a trigger from `status`, not trusted from the statement: the
-- moderation UPDATE (`open` -> `reviewed`) and any later writer get the same
-- stamp, and nothing, including a statement that names `resolved_at`
-- explicitly, can back-date it to make a row eligible early. `awcms_worker` has
-- no UPDATE on the column either (see the grants), which is what every floor
-- below rests on.
--
-- ### Backfill of rows resolved before this migration
--
-- The real resolution time of a report that is already `reviewed`/`dismissed`
-- was never recorded, and `created_at` is EARLIER than it (using it could delete
-- a report before the owner's window has passed). Those rows therefore start
-- counting NOW: they are anonymised no sooner than 90 days and deleted no sooner
-- than 395 days after this migration is applied. Later than the rule, never
-- earlier, and recorded here so nobody reads `resolved_at` of an old row as the
-- moderator's decision time.
--
-- ## Anonymisation, and why the replacement is not NULL or a constant
--
-- `reporter_ip_hash` is NOT NULL and part of the unique dedup index
-- `(tenant_id, comment_id, reporter_ip_hash, reason_code)`. NULL is refused by
-- the column, and one constant would collide for the second report of a comment
-- with the same reason. An anonymised row carries `'anonymized:' || <uuid>`
-- (the shape of `sql/610`, a real value is the `sha256:<hex>` of the request
-- signal and can never start with it): unique per row, one-way, and unmistakably
-- not an address hash. The consequence for dedup is the intended one: an
-- anonymised row no longer represents any reporter, so it never suppresses a
-- NEW report, while a report that is still inside the window keeps blocking
-- duplicates from the same address.
--
-- "Already anonymised" is a property of the DATA (the prefix and a NULL
-- `detail`), not of a parallel flag that could disagree with it.
--
-- ## What `awcms_worker` may do (it had no privilege on this table)
--
--   * read exactly the columns the sweep's predicates and the floors look at:
--     `id`, `tenant_id`, `status`, `resolved_at`, `reporter_ip_hash` (never
--     `detail`, `reason_code`, `comment_id` or the email hash);
--   * UPDATE exactly `reporter_ip_hash` and `detail`, and only in ONE statement
--     that anonymises a whole report (guard below);
--   * DELETE, bounded per row by a RESTRICTIVE policy.
--
-- The guard binds `awcms_worker` only (`current_user`), as the sibling guards do
-- (`sql/610`, `sql/392`); `awcms_app`, behind ABAC, keeps its ordinary
-- privileges, and a single-role deployment is not bound by it. The same 90 and
-- 395 are the descriptor's floors (`comments/module.ts`) and the job's windows.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_comments_reports
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

COMMENT ON COLUMN awcms_comments_reports.resolved_at IS
  'Issue #1933. When the report left `open` (stamped by awcms_comments_reports_resolved_stamp; NULL while open). Rows resolved before sql/985 carry the migration time, not the decision time. The clock of the 90-day anonymisation and the 395-day deletion.';

-- The stamp. BEFORE INSERT OR UPDATE, every role. A report is never resolved
-- while `open`; once resolved the first stamp is kept (a status flip between
-- `reviewed` and `dismissed` does not restart the clock); re-opening clears it.
CREATE OR REPLACE FUNCTION awcms_comments_reports_resolved_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.status = 'open' THEN
    NEW.resolved_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.resolved_at := now();
  ELSE
    NEW.resolved_at := COALESCE(OLD.resolved_at, now());
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_comments_reports_resolved_stamp
  ON awcms_comments_reports;

CREATE TRIGGER awcms_comments_reports_resolved_stamp
  BEFORE INSERT OR UPDATE ON awcms_comments_reports
  FOR EACH ROW
  EXECUTE FUNCTION awcms_comments_reports_resolved_stamp();

COMMENT ON FUNCTION awcms_comments_reports_resolved_stamp() IS
  'Issue #1933 - the ONLY writer of awcms_comments_reports.resolved_at, the clock of the report retention floors; ignores whatever the statement wrote. Pinned exactly by security:readiness.';

-- Backfill (see the header). `awcms_comments_reports` is FORCE ROW LEVEL
-- SECURITY, so the owner is subject to the tenant policy and this tenant-wide
-- statement has no single `app.current_tenant_id` to SET; dropping FORCE for the
-- one statement is the pattern of sql/880. The runner wraps the file in ONE
-- transaction and ALTER TABLE takes ACCESS EXCLUSIVE, so no concurrent session
-- observes the table while FORCE is off. The UPDATE fires the stamp trigger,
-- which writes now() for a resolved row without a stamp.
ALTER TABLE awcms_comments_reports NO FORCE ROW LEVEL SECURITY;

UPDATE awcms_comments_reports
SET status = status
WHERE status <> 'open' AND resolved_at IS NULL;

ALTER TABLE awcms_comments_reports FORCE ROW LEVEL SECURITY;

-- The sweep's own paths. The predicates must be written EXACTLY as the sweep
-- writes them for the planner to use the indexes.
CREATE INDEX IF NOT EXISTS awcms_comments_reports_anonymize_idx
  ON awcms_comments_reports (tenant_id, resolved_at)
  WHERE status <> 'open' AND reporter_ip_hash NOT LIKE 'anonymized:%';

CREATE INDEX IF NOT EXISTS awcms_comments_reports_resolved_idx
  ON awcms_comments_reports (tenant_id, resolved_at)
  WHERE status <> 'open';

-- The worker's privileges. The REVOKE is a no-op today (sql/066 never granted
-- the worker this table) and makes the end state independent of any earlier
-- grant.
REVOKE ALL ON awcms_comments_reports FROM awcms_worker;

GRANT SELECT (id, tenant_id, status, resolved_at, reporter_ip_hash)
  ON awcms_comments_reports TO awcms_worker;
GRANT UPDATE (reporter_ip_hash, detail)
  ON awcms_comments_reports TO awcms_worker;
GRANT DELETE ON awcms_comments_reports TO awcms_worker;

-- The guard: the only UPDATE the worker may make is the anonymisation of a
-- whole report that was resolved more than 90 days ago. `detail` is emptied, and
-- the hash is replaced by exactly `anonymized:` + a lowercase uuid (a bare
-- prefix would be a covert write channel for data the sweep is meant to erase).
CREATE OR REPLACE FUNCTION awcms_comments_reports_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'open'
     OR OLD.resolved_at IS NULL
     OR OLD.resolved_at >= now() - interval '90 days'
     OR NEW.detail IS NOT NULL
     OR NEW.reporter_ip_hash !~ '^anonymized:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'the comments retention sweep anonymises a whole report, resolved for 90 days, or nothing'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_comments_reports_worker_guard
  ON awcms_comments_reports;

CREATE TRIGGER awcms_comments_reports_worker_guard
  BEFORE UPDATE ON awcms_comments_reports
  FOR EACH ROW
  EXECUTE FUNCTION awcms_comments_reports_worker_guard();

COMMENT ON FUNCTION awcms_comments_reports_worker_guard() IS
  'Issue #1933 - for awcms_worker ONLY: a report may only be anonymised whole (detail emptied, hash replaced by anonymized:<uuid>) once resolved for 90 days. Pinned exactly by security:readiness.';

-- The worker's DELETE, bounded per row: a report that is `open`, or was
-- resolved less than 395 days ago, is not the worker's to remove. `resolved_at`
-- is not writable by the worker (the column grant) and is stamped by the trigger.
DROP POLICY IF EXISTS awcms_comments_reports_worker_retention_floor
  ON awcms_comments_reports;

CREATE POLICY awcms_comments_reports_worker_retention_floor
  ON awcms_comments_reports
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (status <> 'open' AND resolved_at < now() - interval '395 days');
