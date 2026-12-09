---
"awcms": patch
---

fix(admin-ui): the row "More" menu no longer shuts itself when the scroll event fired by focusing or clicking its trigger arrives a frame after it opened. A scroll or resize now re-places the open menu beside its trigger and closes it only when the trigger has left the screen. The ABAC policies and booking e2e tests also wait for `aria-expanded="true"` before touching a menu item.
