---
"awcms": patch
---

fix(admin): the top bar fits a 320px screen (Issue #2222). At 320 CSS px, the width WCAG 2.2 SC 1.4.10 names, the admin top bar was wider than the screen, so every admin screen scrolled sideways: by 25px for an account with one short role and by 125px for one with a long role list, which still overflowed at 414px. Below 768px the hairline before the account is dropped, the theme toggle is the same 32px square as the other icon controls, and a role list that does not fit ends in an ellipsis. Below 360px the role line is dropped and the initials are the link; its accessible name still carries the roles. The width sweep now also loads every static admin screen at 320×256, and a new spec measures the top bar control by control.
