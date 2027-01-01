---
"awcms": minor
---

The blog configuration and taxonomy routes (ads, menus, widgets, templates, terms, theme, settings and internal tag link settings) now run on the tenant route factory, so the default per-principal rate limit applies to their writes (ADR-0193 step 4, wave 7). Permission checks, audit rows, soft delete, cache purges and success responses are unchanged, except that an invalid body or query, and a body that is too large, are now answered after the session and permission checks. The blog post and page routes are not part of this wave.
