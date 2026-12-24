---
"awcms": patch
---

fix(admin): tables and detail screens fit a phone.

- `/admin/subject-requests`: both tables show each request as a card below 768px, like other admin tables. The page was about 500px wider than a 320px window, so "Approve and erase" and "Reject" were outside it. It scrolled sideways at 768px and 1024px too (Issue #2280).
- Every table that turns into cards: the cards stood 12px to the right and 12px past their box. They now line up with the rest of the page (Issue #2284).
- In a card, what does not fit beside the label goes to the next line. Before, it was cut off, on nine screens at 320px: the name of a menu item on `/admin/sidebar-menu`, "This device" on `/admin/account`, the last button of a row on `/admin/users` (Issue #2284).
- The first cell of many cards, for example on `/admin/inventory` and `/admin/tax`, is a row header. It could not wrap and did not show its label; now it does both (Issue #2284).
- Screens with a list of details: the labels leave room for the values, and a long status label goes on to a second line instead of making the page wider. `/admin/omnichannel-inbox/[id]` was more than 100px too wide (Issue #2272).
- The notes on `/admin/omnichannel-inbox/[id]` stand below each other. They stood in two columns, and at 320px the second note had one letter per line (Issue #2272).

In a window of 768px and wider only those notes and `/admin/subject-requests` change: its two tables now stand in the same scroll box as other tables.
