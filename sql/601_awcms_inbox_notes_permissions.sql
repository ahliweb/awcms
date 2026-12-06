-- omnichannel_inbox -- permissions of the internal staff notes (Issue #1668,
-- ADR-0160 K19.13). Default-deny, separately grantable from the conversation
-- permissions: a supervisor may read the notes without being able to add one.
-- Visibility still follows the conversation's business scope.

INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('omnichannel_inbox', 'notes', 'read',
   'Read the internal notes (closed code, author, time; never free text) of the inbox conversations the caller may see'),
  ('omnichannel_inbox', 'notes', 'create',
   'Add an internal note, chosen from the fixed platform list of note codes, to an inbox conversation the caller may see (audited)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
