---
"awcms": patch
---

fix(blog-content): Delete on `/admin/blog` and `/admin/blog-pages` works. Both screens sent the request without the `reason` that the API requires, so every delete was refused with a 400. The button now opens the reason panel, and the reason that was typed is stored with the row and in the audit trail. On every screen with a row menu, closing a dialog that a menu item opened returns keyboard focus to that menu's button. The red button of the reason panel has the shape of a button again, and looks disabled until there is a reason, on all ten screens that use it (#2244).
