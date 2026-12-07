---
"awcms": minor
---

feat(admin-ui): `RowActions` on six more System tables (Issue #1796). Offices (Save; Delete), omes jobs (Approve retry; Cancel), SEO 404 observations (Resolve; Dismiss), user groups (Rename; Add member, Remove member), business-scope exceptions (Approve; Reject) and the people of a channel account (Save role; Remove) now show one primary action and a "More" menu with the destructive item last. The items keep their `js-*`/class hooks, so the existing handlers, single flight and confirmation dialogs are unchanged. No API change.
