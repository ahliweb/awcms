---
"awcms": patch
---

WhatsApp through Meta uses Graph API `v27.0` by default. The old default, `v21.0`, ends on 21 January 2027. A deployment that sets `WHATSAPP_META_API_VERSION` itself keeps its value and must raise it before that date (#2380).
