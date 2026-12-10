-- crm_follow_up -- a second closed reason for a notice the dispatcher does not
-- send: `permission_missing` (Issue #1877 audit, LOW-B). Forward-only; the CHECK
-- it widens lives in `sql/750`, which is applied and is NOT edited.
--
-- `scope_lost` (ADR-0183 section 2) means the recipient holds the key that opens
-- a task but no longer covers the business scope of the task's pipeline. Since
-- the scope reader of `sql/768` also refuses a recipient who does not hold
-- `crm_follow_up.tasks.read` at all (or holds it only through a scoped grant
-- while being unconfined), that is a DIFFERENT operational fact (a role was
-- removed, not a person moved), so it gets its own closed reason instead of
-- being reported as a scope change. The column stays closed: this adds exactly
-- one value and keeps every other.

ALTER TABLE awcms_crm_follow_up_notifications
  DROP CONSTRAINT IF EXISTS awcms_crm_follow_up_notifications_reason_check;

ALTER TABLE awcms_crm_follow_up_notifications
  ADD CONSTRAINT awcms_crm_follow_up_notifications_reason_check
  CHECK (
    (status IN ('pending', 'enqueued') AND settle_reason IS NULL)
    OR (status IN ('cancelled', 'suppressed')
        AND settle_reason IN ('task_closed', 'lead_stopped',
                              'recipient_inactive', 'recipient_changed',
                              'calendar_unschedulable', 'not_queued',
                              'scope_lost', 'permission_missing'))
  );
