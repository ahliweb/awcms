---
"awcms": minor
---

feat(whatsapp_delivery): a message can go to somebody Meta names only by a business-scoped user id (Issue #2347, port 1.7.0, `sql/1065`): the recipient `{ kind: "user_id", userId }`, through a tenant-owned Meta number and never for a one-time code. Ban (`POST /api/v1/whatsapp/suppressions` with `userId`), 24-hour window, status and `eraseRecipient` know it. Deploy the web app and the dispatcher together: an older dispatcher takes the id for a number.
