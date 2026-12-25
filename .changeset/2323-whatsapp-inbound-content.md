---
"awcms": minor
---

feat(whatsapp): a module of the app can take the content of inbound WhatsApp messages (#2323)

A module declares `whatsappInboundHandlers` in its own descriptor and is called
once for each new verified Meta webhook, in the webhook's transaction. AWCMS
declares none and still stores no message content. A handler that fails undoes
the whole webhook, so that Meta sends it again. Module contract 4.25.0.
