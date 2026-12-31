---
"awcms": patch
---

The table picker in the dry-run plan form on `/admin/data-lifecycle` now lists the tenant-scoped tables. Its options were rendered from registry rows without unwrapping the descriptor, so every option had an empty value and text.
