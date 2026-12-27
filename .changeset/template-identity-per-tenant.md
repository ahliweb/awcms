---
"awcms": minor
---

feat(whatsapp_delivery): an operator can set the name and language a WhatsApp template has at Meta, per WhatsApp Business Account (Issue #2254, `sql/1060`): `GET`, `PUT` and `DELETE /api/v1/whatsapp/meta-template-identities`. Without a row the name its module declares counts, as before. A name that is not recorded as approved on that account sends nothing. Run `bun run db:migrate` first, then deploy the web app and the jobs together, and only then set names: an older dispatcher sends the declared one.
