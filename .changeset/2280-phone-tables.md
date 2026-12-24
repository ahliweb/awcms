---
"awcms": patch
---

fix(admin): tables and detail screens fit a phone.

- `/admin/subject-requests`: both tables show each request as a card below 768px, like other admin tables. The page was about 500px wider than a 320px window, so "Approve and erase" and "Reject" were outside it (Issue #2280).
- Every table that turns into cards: the cards stood 12px to the right and 12px past their box. They now line up with the rest of the page. On `/admin/account` and `/admin/sidebar-menu` their right edge was cut off (Issue #2284).
- Screens with a list of details: a long status label goes on to a second line instead of making the page wider. `/admin/omnichannel-inbox/[id]` was 107px too wide (Issue #2272).

Nothing changes in a window of 768px and wider, except that the two tables of `/admin/subject-requests` now stand in the same scroll box as other tables.
