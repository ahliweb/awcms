---
"awcms": minor
---

feat(whatsapp): a template can choose that a message never arrives twice, and no text is cut (#2324)

`deliveryPolicy: "at_most_once"` on a WhatsApp template: a send the provider may
already have taken is not repeated and ends `failed` with `outcome_unknown`; a
signed Meta status can still turn it into `sent`. Templates that say nothing are
repeated as before. A text over its limit is now refused (`TEXT_TOO_LONG`)
instead of cut, for every template, and `multilineVariables` keeps line breaks.
Meta and Fonnte calls no longer follow redirects. Migration `sql/1002`. Module
contract 4.26.0, `whatsapp_delivery` port 1.4.0.
