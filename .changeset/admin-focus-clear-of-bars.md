---
"awcms": patch
---

fix(admin): the control that has the focus is no longer hidden behind the top bar or the save bar (#2313)

- Going back with Shift+Tab, the focus could stop on a control behind the top bar. Going forward on a settings screen, it could stop behind the save bar. The page now scrolls until the control is in sight.
- "Skip to main content" shows the start of the page below the top bar.
