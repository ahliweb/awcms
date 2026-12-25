---
"awcms": patch
---

fix(whatsapp): a large delivery from Meta is applied whole or refused, never cut (#2323)

- The webhook reads bodies of up to 3 MiB from Meta and applies every update in them. Before, everything after the 500th was dropped although Meta got a success, and a body above 128 KiB was refused.
- A caller who has not shown a good callback token still gets only 128 KiB read. A whole body has 30 seconds to arrive.
- A message from somebody whose phone number Meta does not send opens the 24-hour reply window. A notice from WhatsApp itself no longer does.
- A full delivery no longer makes people's screens wait. Deliveries now share the `background_sync` database slots with node sync, visitor analytics and other webhooks.
- A reverse proxy in front of `/api/v1/whatsapp/webhooks/` must let 3 MB through.
