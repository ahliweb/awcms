---
"awcms": patch
---

fix(admin): what stands above or below a table does not touch it (#2326)

- On wide screens, page buttons, hints, forms, filters, and figures touched the frame of a table in 56 places on 43 admin screens. They now stand 12px away, the same as a heading above a table.
- On a phone, nine of these places touched too and have the same distance now. No other distance on a phone has changed, and the dashboard looks the same as before.
