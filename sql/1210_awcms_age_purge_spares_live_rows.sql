-- data_lifecycle -- the age purge deletes only rows that may go (Issue #2434).
-- Forward-only; no applied migration is edited and no row is changed here.
--
-- `bun run data-lifecycle:archive-purge` runs as `awcms_worker`. It chose rows by
-- age alone, so confirmed newsletter subscribers, active servers and enrolled
-- workers were deleted some weeks after they were created. The rule which rows
-- may go now stands in the module descriptors (`purgeableRows`) and the engine
-- applies it. This migration adds what the DATABASE has to say:
--
--   1. SELECT on the few columns the new conditions read. No credential column
--      and no address is among them.
--   2. A RESTRICTIVE DELETE floor on the five tables where a wrong delete costs
--      most. It still holds when a job of an older release runs against this
--      schema (a rolled-back deployment, a container nobody restarted): that job
--      still picks rows by age, and the floor keeps the ones in force.
--   3. No DELETE any more on the repository settings, which never go by age.
--
-- The floors use the SHORTEST period each descriptor allows, so they never
-- refuse a row the engine may delete. They bind `awcms_worker` only: an operator
-- clears a setting as `awcms_app`, as before. Nothing in this repository deletes a
-- newsletter subscriber on request; this file does not add or remove a way.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. What the conditions read.
GRANT SELECT (status, confirmation_sent_at)
  ON awcms_newsletter_subscribers TO awcms_worker;
GRANT SELECT (expires_at) ON awcms_password_reset_tokens TO awcms_worker;
GRANT SELECT (expires_at) ON awcms_invitations TO awcms_worker;
GRANT SELECT (expires_at) ON awcms_delegated_access_grants TO awcms_worker;
GRANT SELECT (server_id, status, challenge_expires_at, updated_at)
  ON awcms_omes_enrollments TO awcms_worker;

-- 2. The floors.
DROP POLICY IF EXISTS awcms_newsletter_subscribers_worker_retention_floor
  ON awcms_newsletter_subscribers;

CREATE POLICY awcms_newsletter_subscribers_worker_retention_floor
  ON awcms_newsletter_subscribers
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    status = 'pending'
    AND COALESCE(confirmation_sent_at, created_at) < now() - interval '7 days'
  );

DROP POLICY IF EXISTS awcms_delegated_access_grants_worker_retention_floor
  ON awcms_delegated_access_grants;

CREATE POLICY awcms_delegated_access_grants_worker_retention_floor
  ON awcms_delegated_access_grants
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '90 days');

DROP POLICY IF EXISTS awcms_omes_servers_worker_retention_floor
  ON awcms_omes_servers;

CREATE POLICY awcms_omes_servers_worker_retention_floor
  ON awcms_omes_servers
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    status = 'decommissioned'
    AND updated_at < now() - interval '30 days'
  );

DROP POLICY IF EXISTS awcms_omes_enrollments_worker_retention_floor
  ON awcms_omes_enrollments;

CREATE POLICY awcms_omes_enrollments_worker_retention_floor
  ON awcms_omes_enrollments
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    (
      status IN ('revoked', 'expired')
      AND updated_at < now() - interval '7 days'
    )
    OR (
      status = 'pending'
      AND COALESCE(challenge_expires_at, created_at) < now() - interval '7 days'
    )
    OR EXISTS (
      SELECT 1
      FROM awcms_omes_servers s
      WHERE s.tenant_id = awcms_omes_enrollments.tenant_id
        AND s.server_id = awcms_omes_enrollments.server_id
        AND s.status = 'decommissioned'
        AND s.updated_at < now() - interval '7 days'
    )
  );

-- A finished job stays while its request exists (an approved request without a job
-- is sent to the server again) and while its result exists (the result would be
-- deleted with it). The lookup uses the unique index of the results.
DROP POLICY IF EXISTS awcms_omes_jobs_worker_retention_floor
  ON awcms_omes_jobs;

CREATE POLICY awcms_omes_jobs_worker_retention_floor
  ON awcms_omes_jobs
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    state IN ('completed', 'failed', 'cancelled')
    AND updated_at < now() - interval '14 days'
    AND operation_request_id IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_omes_worker_results r
      WHERE r.tenant_id = awcms_omes_jobs.tenant_id
        AND r.server_id = awcms_omes_jobs.server_id
        AND r.idempotency_key = awcms_omes_jobs.idempotency_key
    )
  );

-- 3. A setting is cleared by an operator (awcms_app), never by a job.
REVOKE DELETE ON awcms_omes_repository_progress_config FROM awcms_worker;
