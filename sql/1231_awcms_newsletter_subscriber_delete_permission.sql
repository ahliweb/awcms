-- newsletter -- the permission of `DELETE /api/v1/newsletter/subscribers/{id}`
-- (Issue #2449). Its own permission: whoever may suppress an address could not
-- remove one before.
--
-- Not granted to any existing role (the rule of sql/955): it is new authority.
-- `bun run identity-access:permissions:backfill` gives it to the owner role of
-- the tenants that exist already.

INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('newsletter', 'subscribers', 'delete',
   'Remove an address from the subscriber list for good; a suppressed address stays refused through a keyed hash')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

-- The description promised a removal that did not exist.
UPDATE awcms_permissions
SET description = 'Suppress a subscriber'
WHERE module_key = 'newsletter'
  AND activity_code = 'subscribers'
  AND action = 'configure';
