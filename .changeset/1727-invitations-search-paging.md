---
"awcms": minor
---

feat(admin-ui): `/admin/invitations` gains search, a status filter and paging in both directions (Issue #1727, second slice; stacked on the audit-trail slice). The list showed the newest 100 invitations and a footnote pointing at the JSON API for older ones. It now searches, filters by status and pages in SQL (`listInvitationsPage`): Next shows older invitations, Previous newer ones. Search matches the invitee's display name and the role codes the invitation carries, never the address: the list shows the address masked, and a search over the raw value would undo the masking one character at a time. `GET /api/v1/invitations` gains `q` (at most 100 characters; `%`, `_` and `\` match themselves) and `limit` (1 to 100; the default stays 100); a bad `q` or `limit` is a 400. `nextCursor` is now only returned when another page really exists (it used to appear whenever a page was exactly full). The create, resend and revoke script is untouched.
