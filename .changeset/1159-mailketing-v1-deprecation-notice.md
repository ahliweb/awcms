---
"awcms": patch
---

feat(email): opt-in Mailketing v1 deprecation notice (Issue #1159, ADR-0151). New `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE=true` makes `config:validate`, `email:dispatch` and every dispatch pass warn that Mailketing v1 is deprecated while `EMAIL_PROVIDER=mailketing` runs on v1. Warning only: v1 stays the default, no message or behaviour changes, nothing switches silently. Silent for v2, other providers and unknown versions. The v2 default flip and v1 removal remain owner decisions after the live stage-2 check.
