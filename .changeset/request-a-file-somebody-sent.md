---
"awcms": minor
---

feat(whatsapp_delivery): a module can ask for a file somebody sent over WhatsApp (Issue #2359, port 1.8.0, module contract 4.29.0, `sql/1070`): `requestInboundMedia`, `getInboundMediaStatus` and the descriptor field `whatsappMediaReceivers`. Off by default. Run `bun run db:migrate` first, then deploy the new web app and jobs: without the table the erasure of a recipient fails, and so does the whole queue purge of a tenant, old messages included. The job that fetches the file is a separate change; until then every request is refused as `DISABLED` unless `WHATSAPP_MEDIA_FETCH_ENABLED` is set.
