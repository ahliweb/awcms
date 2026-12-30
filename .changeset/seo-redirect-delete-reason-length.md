---
"awcms": patch
---

`DELETE /api/v1/seo/redirects/{id}` checks the 500-character limit on `reason` before it writes. A longer reason was answered with `400` after the rule had already been soft-deleted and audited; it now changes nothing.
