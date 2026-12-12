-- domain_event_runtime -- retention of `awcms_domain_events` (Issue #1694,
-- sub-issue of epic #1397; owner decision of 10 December 2026): the worker
-- gets a NARROW DELETE on the outbox, as an explicit exception to the
-- append-only rule of `sql/409`.
--
-- ## What `sql/409` did, and what stays
--
-- `sql/409` REVOKEd UPDATE, DELETE and TRUNCATE on `awcms_domain_events` from
-- `awcms_app` and said "no retention descriptor, no erasure UPDATE". Nothing
-- there touched `awcms_worker`, which holds exactly SELECT and INSERT (`sql/022`).
-- This migration adds ONE verb to ONE role:
--
--   * `awcms_app` is unchanged: still no UPDATE, DELETE or TRUNCATE.
--   * `awcms_worker` gets DELETE (not UPDATE, not TRUNCATE), bounded per row by
--     the floor below.
--   * The dedicated dispatch roles (`awcms_social_dispatch`,
--     `awcms_telegram_engagement_dispatch`) are unchanged: INSERT/SELECT only.
--
-- ## The rule the floor enforces (owner decision)
--
-- An event is deleted only when BOTH hold:
--
--   1. NO delivery row names it. `awcms_domain_event_deliveries.event_id` is the
--      one foreign key into this table. A `pending` delivery is work, a
--      `dead_letter` one is waiting for an operator, and a delivery a replay row
--      references is never purged by `purgeSettledDeliveries`, so "no delivery
--      row left" is exactly "every delivery was settled, was not replayed, and
--      was itself purged" (delivery retention: 120 days after it settled).
--   2. It was recorded more than 120 days ago.
--
-- Why 120 and why on `recorded_at`. The owner's rule is "90 days after the last
-- delivery settled, and only after its own deliveries were deleted". Once the
-- deliveries are gone their settle time is gone with them, so the clock cannot
-- be read back. What can be read is this: a delivery is purged no earlier than
-- 90 days after it settled (`purgeSettledDeliveries` clamps its window to a
-- 90-day minimum and the job runs it at 120), so an event whose deliveries have
-- vanished was settled at least 90 days ago -- the owner's condition, by
-- construction, not by inference from a timestamp. `recorded_at` can only be
-- EARLIER than the settle time, so it is never a substitute for it; it is the
-- floor for the one case the delivery argument does not cover, an event that
-- never had a delivery row (no registered consumer at append time, or written by
-- a dispatch role whose delivery INSERT `sql/374` revoked). Fan-out is not
-- deferred: `appendDomainEvent` inserts the event and its deliveries in ONE
-- transaction, so an event with no delivery row is final, never "not yet fanned
-- out". 120 days is one delivery-retention window: such an event lives exactly
-- as long as an event whose delivery settled at once.
--
-- ## Two layers, both keyed on the worker
--
-- A RESTRICTIVE DELETE policy `TO awcms_worker` (a row failing it is invisible
-- to the worker's DELETE, whatever the statement says) and a BEFORE DELETE
-- trigger for members of `awcms_worker` (the test a `TO awcms_worker` policy
-- applies, superusers aside) that refuses the same rows with 23514. The trigger
-- is the half that still holds if the policy is dropped or does not bind; the
-- policy is the half that makes a violating row not even visible. The request
-- role is not bound by either: it has no DELETE at all. A single-role deployment
-- (where the connecting role owns the table) is not narrowed here, exactly as in
-- `sql/409`.
--
-- What the floor does NOT cover: the sync-replication horizon (ADR-0077). Which
-- event types a node may still pull is application policy (an empty list today,
-- `sync-storage/domain/sync-replication.ts`) and the retention job honours it;
-- raw SQL as `awcms_worker` is bound by the two invariants above only.
--
-- ## The clock is not writable by the worker
--
-- `recorded_at` is written at INSERT. The worker holds no UPDATE, so it cannot
-- move it. An INSERT-capable role can back-date its OWN new row; that can only
-- make that row deletable early, never an existing one.
--
-- Forward-only and idempotent. No explicit BEGIN/COMMIT: the runner wraps the
-- file.

GRANT DELETE ON awcms_domain_events TO awcms_worker;

DROP POLICY IF EXISTS awcms_domain_events_worker_retention_floor
  ON awcms_domain_events;

CREATE POLICY awcms_domain_events_worker_retention_floor
  ON awcms_domain_events
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    recorded_at < now() - interval '120 days'
    AND NOT EXISTS (
      SELECT 1 FROM awcms_domain_event_deliveries d
      WHERE d.tenant_id = awcms_domain_events.tenant_id
        AND d.event_id = awcms_domain_events.id
    )
  );

CREATE OR REPLACE FUNCTION awcms_domain_events_delete_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF pg_has_role(current_user, 'awcms_worker', 'USAGE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     )
     AND (
       OLD.recorded_at >= now() - interval '120 days'
       OR EXISTS (
         SELECT 1 FROM awcms_domain_event_deliveries d
         WHERE d.tenant_id = OLD.tenant_id AND d.event_id = OLD.id
       )
     ) THEN
    RAISE EXCEPTION 'a domain event is purged only past its retention window and after its deliveries'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_domain_events_delete_floor
  ON awcms_domain_events;

CREATE TRIGGER awcms_domain_events_delete_floor
  BEFORE DELETE ON awcms_domain_events
  FOR EACH ROW
  EXECUTE FUNCTION awcms_domain_events_delete_floor();

COMMENT ON FUNCTION awcms_domain_events_delete_floor() IS
  'Issue #1694 - for members of awcms_worker ONLY: an outbox event may be deleted only when recorded more than 120 days ago and no delivery row names it. Pinned exactly by security:readiness.';

COMMENT ON TABLE awcms_domain_events IS
  'Issues #1346 and #1694 - the transactional outbox, append-only for awcms_app (no UPDATE, DELETE or TRUNCATE). awcms_worker alone may DELETE, under a RESTRICTIVE policy and a trigger: only events recorded more than 120 days ago that no delivery row names. Purged by `bun run domain-events:events:purge` after `domain-events:deliveries:purge`.';
