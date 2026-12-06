---
"awcms": patch
---

test(whatsapp-delivery): the "one queue, no dual write" assertion in `whatsapp-sender-routing.test.ts` now enumerates only tables under this module's own `awcms_whatsapp_` prefix instead of every `awcms_*whatsapp*` table in `sql/`, so a legitimate WhatsApp queue owned by another (derived) module no longer fails it. A second table under `awcms_whatsapp_` still does (Issue #1735).
