-- Issue #2403, ADR-0203 section 4: the four permissions of the restriction of
-- processing. The same keys as src/modules/data-lifecycle/domain/processing-restriction-permissions.ts.
--
-- No maker and checker: applying is urgent and can be undone. One's own request
-- has a rule of its own, in the application.
--
-- Extends the global catalog only. No existing role gets a permission here; a
-- tenant that exists already gives them to its owner role with
-- `bun run identity-access:permissions:backfill`.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('data_lifecycle', 'processing_restriction', 'read',
   'Read the requests to restrict the processing of a person''s data, with their reasons'),
  ('data_lifecycle', 'processing_restriction', 'create',
   'Record a request to restrict the processing of a person''s data'),
  ('data_lifecycle', 'processing_restriction', 'approve',
   'Apply, refuse or close a request to restrict processing, and record that the person was told'),
  ('data_lifecycle', 'processing_restriction', 'release',
   'Lift a restriction of processing')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
