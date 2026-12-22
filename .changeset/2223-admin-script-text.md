---
"awcms": patch
---

fix(admin): text written by browser scripts follows the reader's language on six screens, and the coverage gate counts the rest (Issue #2223). The term and institution pickers of `/admin/blog`, the sessions panel of `/admin/users`, the validation result of `/admin/theming`, the one-time token of `/admin/machine-credentials`, the access code of `/admin/partners` and the "Remove" button of `/admin/site-profile` were English for everyone, because a browser script cannot translate. The server now renders those 23 texts into `data-msg-*` attributes. English readers see the same words as before. `bun run i18n:screens:check` also counts the text scripts write, per file, against a ledger that may only shrink: 605 texts in 62 files are still English (save errors, delete confirmations, busy labels).
