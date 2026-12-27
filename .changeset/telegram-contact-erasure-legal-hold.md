---
"awcms": patch
---

A legal hold now stops the erasure of a Telegram customer contact. `POST /api/v1/telegram-engagement/contacts/{id}/erase` answers `409 LEGAL_HOLD_ACTIVE` and records the refusal; every purpose is still withdrawn and queued messages are still cancelled. The same request works once the hold is released.
