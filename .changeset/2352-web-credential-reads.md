---
"awcms": minor
---

The web role no longer reads channel ciphertext from the table (`sql/1340`, Issue #2352, the second of two releases). `awcms_app` keeps `SELECT` on every column of `awcms_channel_secrets` except `ciphertext`, and still stores, replaces and erases credentials. The web process reads webhook signing secrets through the function of `sql/1085`; the temporary table fallback is removed.

**Before you upgrade:**

- Run 12.1.0 first. A version older than 12.1.0 that is still running after the migration refuses signed webhooks.
- With `CHANNEL_ACCOUNTS_ENABLED=true`, set `WORKER_DATABASE_URL` to the `awcms_worker` login. Without it, `email:dispatch`, `whatsapp:dispatch`, `whatsapp:media:fetch` and `telegram:dispatch` run as `awcms_app` and cannot open a tenant's channel credential. E-mail and WhatsApp hold (an e-mail older than one hour fails); `telegram:dispatch` marks waiting messages and webhook registrations failed. `security:readiness` fails for that setup.
