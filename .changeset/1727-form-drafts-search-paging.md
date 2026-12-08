---
"awcms": minor
---

feat(admin-ui): `/admin/form-drafts` gains search and keyset paging in both directions (Issue #1727, third slice; stacked on the invitations slice). The list showed the 100 most recently updated drafts with no way further back. It now searches and pages in SQL (`listFormDraftsPage`): Next shows older drafts, Previous more recently updated ones. Search matches the module key, wizard key, resource type and resource id, never the `payload` (whatever the owning wizard stored, possibly personal data). The cursor carries the full microsecond text of `updated_at`, the column the list is ordered by. `GET /api/v1/form-drafts` gains `q`, `limit` (1 to 100; default stays 100) and `cursor` and returns `nextCursor`; the response shape is otherwise unchanged and a wizard resuming its own draft by `moduleKey`/`wizardKey`/`status` is unaffected. `moduleKey` and `wizardKey` on the screen are still honoured from the URL and now show as removable chips.
