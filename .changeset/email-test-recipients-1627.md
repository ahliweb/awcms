---
"awcms": minor
---

feat(email): management of the test-send recipient allowlist (Issue #1627, follow-up of #1521). `GET|POST /api/v1/email/test-recipients` and `DELETE /api/v1/email/test-recipients/{id}` list, add and remove the addresses a test email may be sent to, and a "Test-recipient list" section on `/admin/email-senders` drives them. New high-risk permission `email.test_recipients.manage` (`sql/490`; not `senders.test`; run `identity-access:permissions:backfill` for existing tenants), a signed-in person only, `Idempotency-Key` on both mutations, at most 25 addresses per tenant, audit at `warning` with the id and the masked address only. `awcms_app` gains exactly INSERT and DELETE on `awcms_email_test_recipients` (no UPDATE; FORCE RLS unchanged); `security:readiness` pins the exact privilege set and adds a behavioural probe as `awcms_app`. No step-up (recorded decision: the list holds no credential).
