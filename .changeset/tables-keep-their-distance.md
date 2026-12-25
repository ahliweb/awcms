---
"awcms": patch
---

fix(admin): what stands above or below a table does not touch it (#2326)

- On wide screens, page buttons, hints, forms, filters, and figures touched the frame of a table in 57 places on 43 admin screens. They now stand 12px away, the same as a heading above a table.
- The table on the dashboard looks the same as before. On a phone, only the places that touched have changed.
