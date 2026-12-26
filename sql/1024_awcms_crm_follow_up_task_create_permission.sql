-- crm_follow_up -- the `tasks.create` permission (Issue #2337, ADR-0159
-- addendum of 26 December 2026).
--
-- `POST /api/v1/crm-follow-up/leads/{leadId}/tasks` makes a dated follow-up task
-- for one lead, for oneself or for a named colleague. It is its own permission:
-- `tasks.update` means "close a task", and widening it would hand every role
-- that holds it a power nobody decided to give. Enforced by the route in the
-- same change (the permission-never-seeded trap in AGENTS.md).
--
-- ## Who holds it
--
-- This migration extends the GLOBAL catalog and grants nothing, so no role that
-- exists when it runs holds the key. Two things do grant it, both to the `owner`
-- role and to no other:
--
--   * a tenant created AFTER this migration: `platform-bootstrap.ts` gives its
--     owner role every tenant permission that exists then, this one included;
--   * `bun run identity-access:permissions:backfill`, for the owner role of a
--     tenant created earlier.
--
-- So upgrade `crm-follow-up:dispatch` before the web application or together with
-- it, and grant the key only after that. A dispatcher of the previous release does
-- not know staff tasks: it MAILS the free-text title, or, when the lead has a
-- recorded reply, settles the reminder as "lead stopped" for good. The order of a
-- rollback is in ADR-0159.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('crm_follow_up', 'tasks', 'create',
   'Create a dated follow-up task for a lead, for oneself or a colleague who can work on it (refused for a closed lead, after a withdrawn consent and after a manual stop; audited)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- A reply no longer blocks every new task; say so in the catalogue.
UPDATE awcms_permissions
SET description = 'Record a stop signal for a lead (reply received, consent withdrawn, sender blocked, manual): cancels its open tasks and pending notifications and blocks new ones; a reply does so for the tasks of rules only (high-risk, audited at warning)'
WHERE module_key = 'crm_follow_up'
  AND activity_code = 'stop_signals'
  AND action = 'create';
