---
"awcms": minor
---

feat(data-lifecycle): people are told by e-mail before and after a deleted profile is erased automatically (#2405, first part; accounts follow). `data-lifecycle:erasure-notices:queue` writes to them from 7 days before the date, and the database (`sql/1190`, `sql/1191`) refuses the erasure until 72 hours after that e-mail was queued. Somebody who cannot be told is erased on time and counted. **Operators:** `data-lifecycle:retained-profile-anonymization:run` now needs `EMAIL_RECIPIENT_HASH_KEYS` when `EMAIL_ENABLED=true`, and its first run tells people instead of erasing them; if you enabled it, also enable the new job, earlier in the night. `ERASURE_NOTICES_ENABLED=false` switches the e-mails off; `security:readiness` then warns. Fill in the contact of the site profile, because the e-mail names it.
