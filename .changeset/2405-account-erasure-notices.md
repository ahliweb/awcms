---
"awcms": minor
---

feat(data-lifecycle): people are told by e-mail before and after the data of their inactive account is erased (#2405, second part). `data-lifecycle:account-erasure-notices:queue` writes to them from 7 days before the 90 days end. A retention proposal can be approved 72 hours after that e-mail was queued; before that the decide endpoint answers `409 ERASURE_NOTICE_PENDING`, and the database (`sql/1192`, `sql/1193`) refuses it too. The approval queues a second e-mail and cancels the first one if it still waits. Somebody who cannot be told can be approved without a wait. A request of the person herself does not change. **Operators:** the new job is on in the shipped crontab and needs `EMAIL_RECIPIENT_HASH_KEYS` when `EMAIL_ENABLED=true`. Proposals that wait for a decision today can be approved 72 hours after the first run of that job.
