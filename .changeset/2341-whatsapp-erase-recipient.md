---
"awcms": minor
---

feat(whatsapp): a person can be erased from the WhatsApp queue, and stays un-messaged (#2341)

- An approved erasure request now also empties the messages to the person's numbers, cancels the ones still waiting, and unlinks a granted marketing consent. Somebody who asked to stop stays refused: only the keyed hash of the ban is kept.
- `WhatsappDeliveryPort.eraseRecipient` does the same for one number, for a module that erases a lead or a guest.
- A legal hold on WhatsApp data refuses the approval with `409 ERASURE_BLOCKED`. The request stays pending and can be approved after the release.
- `clearContentAtEnd` on a template empties the content of a message as soon as it ends.
- Keep every key of `WHATSAPP_RECIPIENT_HASH_KEYS` for as long as a ban made under it must hold.

Migration `sql/1003`. Module contract 4.27.0, `whatsapp_delivery` port 1.5.0.
