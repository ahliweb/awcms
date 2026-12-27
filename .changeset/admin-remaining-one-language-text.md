---
"awcms": patch
---

Text that was English for every reader now follows the reader's language: option lists and names on admin screens, `aria-label`s, the busy label of the reason panel, the sidebar menu screen, `/register` and `/accept-invitation`. Both pages are now kept out of shared caches, like `/login`. `i18n:screens:check` also refuses a literal `aria-label` on an admin screen (#2247).
