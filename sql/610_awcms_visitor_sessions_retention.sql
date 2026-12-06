-- visitor_analytics -- retention of `awcms_visitor_sessions` (Issue #1686, the
-- pilot of epic #1397; owner decision K19 of 6 December 2026, class
-- "Telemetri": anonymise the hashes and the address after 90 days, delete the
-- row after 13 months, keep the daily rollups). Forward-only; `sql/050` is
-- applied and is NOT edited.
--
-- ## What this adds, and what it deliberately does not
--
-- The purge itself is the existing job (`bun run analytics:purge`,
-- `purgeVisitorAnalyticsData`), now registered as a delegated adopter of the new
-- `visitor_analytics.visitor_sessions` descriptor. This migration adds only what
-- the DATABASE must say about the worker role that runs it:
--
--   1. A partial index over the rows that still need anonymising.
--   2. The worker's UPDATE on the table narrowed from the whole row to the
--      columns the purge writes, so `last_seen_at` (the age every floor below
--      rests on) is NOT writable by the role the floors restrict.
--   3. A BEFORE UPDATE guard that bounds the VALUES the worker may write.
--   4. A RESTRICTIVE per-row DELETE floor for the worker.
--
-- No column is added and nothing is backfilled. "Already anonymised" is a
-- property of the DATA, not of a parallel flag that could disagree with it:
-- `visitor_key_hash` is NOT NULL, so an anonymised row carries
-- `'anonymized:' || <uuid>` there (a real value is `sha256:<hex>` and can never
-- start with it), and every statement below reads that.
--
-- ## The floors rest on a column the worker cannot write
--
-- `sql/050` gave `awcms_worker` a table-level UPDATE. A floor on `last_seen_at`
-- under that grant could be defeated by the role it restricts: back-date the row,
-- then delete or anonymise it. The UPDATE is revoked and re-granted on exactly
-- the columns the purge writes; `last_seen_at`, `first_seen_at`, `created_at`,
-- `tenant_id` and `id` are not among them. `awcms_app` (the collector, which
-- moves `last_seen_at` FORWARD only) is unaffected.
--
-- A REVOKE only removes a privilege granted BY THE SAME GRANTOR (sql/304):
-- `security:readiness` asks the catalog afterwards and fails the deploy if this
-- was a no-op, and pins the column list in `WORKER_COLUMN_GRANTS`.
--
-- ## What the worker may still write, and the bounds on the values
--
--   * `ip_address`, `login_identifier_snapshot`: only ever to NULL, at any age.
--     Erasing raw detail early is the protective direction (the 30-day raw-detail
--     clear of the existing job, VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS).
--   * `visitor_key_hash`, `ip_hash`, `user_agent_hash`, `identity_id`, `city`,
--     `region`: only in ONE statement that anonymises the whole row (all of them
--     erased, `visitor_key_hash` set to `anonymized:` + a lowercase uuid, the exact
--     shape the purge writes) and only when the row has been idle for 90 days. A
--     partial rewrite, a `visitor_key_hash` of any other shape (a bare
--     `anonymized:` prefix would be a covert write channel), a non-NULL value in
--     the other columns, or a row younger than 90 days is refused with SQLSTATE
--     23514.
--   * `updated_at`: free (it carries no data).
--
-- `country_code`, `timezone`, `browser_*`, `os_name`, `device_type`, `area`,
-- `is_human`, `bot_reason` and `current_path` stay: coarse, non-identifying
-- facts, which are what an anonymised row is kept FOR until it is deleted.
--
-- The guard binds `awcms_worker` only (`current_user`), as the sibling guards do
-- (sql/392): the subject-data erasure and the on-demand purge endpoint run as
-- `awcms_app`, behind ABAC and (for the purge) a legal-hold check, and a
-- single-role deployment (no WORKER_DATABASE_URL) is not bound by it. The same
-- 90 and 395 are the descriptor's own floors and `session-retention-windows.ts`.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- The purge's own path for the anonymise pass: the oldest rows that still hold a
-- real hash. The predicate must be written EXACTLY as the purge writes it for the
-- planner to use the index. Without it, every pass would walk the (up to 13
-- months of) rows already anonymised before reaching one that is not.
CREATE INDEX IF NOT EXISTS awcms_visitor_sessions_anonymize_idx
  ON awcms_visitor_sessions (tenant_id, last_seen_at)
  WHERE visitor_key_hash NOT LIKE 'anonymized:%';

REVOKE UPDATE ON awcms_visitor_sessions FROM awcms_worker;

GRANT UPDATE (
  ip_address, login_identifier_snapshot, visitor_key_hash, ip_hash,
  user_agent_hash, identity_id, city, region, updated_at
) ON awcms_visitor_sessions TO awcms_worker;

CREATE OR REPLACE FUNCTION awcms_visitor_sessions_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN NEW;
  END IF;

  IF (NEW.ip_address IS DISTINCT FROM OLD.ip_address
      AND NEW.ip_address IS NOT NULL)
     OR (NEW.login_identifier_snapshot IS DISTINCT FROM OLD.login_identifier_snapshot
         AND NEW.login_identifier_snapshot IS NOT NULL) THEN
    RAISE EXCEPTION 'the visitor-analytics purge may only erase the raw address and login snapshot of a session'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.visitor_key_hash IS DISTINCT FROM OLD.visitor_key_hash
     OR NEW.ip_hash IS DISTINCT FROM OLD.ip_hash
     OR NEW.user_agent_hash IS DISTINCT FROM OLD.user_agent_hash
     OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
     OR NEW.city IS DISTINCT FROM OLD.city
     OR NEW.region IS DISTINCT FROM OLD.region THEN
    IF OLD.last_seen_at >= now() - interval '90 days'
       OR NEW.visitor_key_hash !~ '^anonymized:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NEW.ip_hash IS NOT NULL
       OR NEW.user_agent_hash IS NOT NULL
       OR NEW.identity_id IS NOT NULL
       OR NEW.city IS NOT NULL
       OR NEW.region IS NOT NULL
       OR NEW.ip_address IS NOT NULL
       OR NEW.login_identifier_snapshot IS NOT NULL THEN
      RAISE EXCEPTION 'the visitor-analytics purge anonymises a whole session, idle for 90 days, or nothing'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_visitor_sessions_worker_guard
  ON awcms_visitor_sessions;

CREATE TRIGGER awcms_visitor_sessions_worker_guard
  BEFORE UPDATE ON awcms_visitor_sessions
  FOR EACH ROW
  EXECUTE FUNCTION awcms_visitor_sessions_worker_guard();

COMMENT ON FUNCTION awcms_visitor_sessions_worker_guard() IS
  'Issue #1686 - for awcms_worker ONLY: the raw address and login snapshot may only be erased; the hashes, linked identity and city/region only by anonymising the whole session once it has been idle for 90 days. Pinned exactly by security:readiness.';

-- The worker's DELETE, bounded per row: a session idle for less than 13 months
-- (395 days) is not the worker's to remove, whatever the job asks. `last_seen_at`
-- is not writable by the worker (the column grant above).
DROP POLICY IF EXISTS awcms_visitor_sessions_worker_retention_floor
  ON awcms_visitor_sessions;

CREATE POLICY awcms_visitor_sessions_worker_retention_floor
  ON awcms_visitor_sessions
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (last_seen_at < now() - interval '395 days');
