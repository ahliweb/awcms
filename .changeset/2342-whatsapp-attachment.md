---
"awcms": minor
---

feat(whatsapp): a reply can carry one PDF, JPEG or PNG (#2342)

- A module that owns a file declares a source (`whatsappAttachmentSources`) and a template with `attachment: "required"`, and passes `attachment` to `WhatsappDeliveryPort.enqueue`. The file is read just before it is sent and is never stored in the queue.
- Only through a tenant's own Meta number and inside the 24-hour window. A PDF may have 16 MB, a picture 5 MB. The platform does not scan for malware: the module states that it did.
- Consent, window and sender are checked before the file is read and again after it was uploaded. The message is never sent twice.
- The reference, hash and name of the file are emptied when the message ends.
- **Off by default.** Migrate, deploy the web process and the jobs, then set `WHATSAPP_ATTACHMENTS_ENABLED=true`. An older `whatsapp:dispatch` would send the text without the file.

Migration `sql/1004`. Module contract 4.28.0, `whatsapp_delivery` port 1.6.0.
