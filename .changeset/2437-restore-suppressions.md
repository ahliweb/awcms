---
"awcms": minor
---

After a restore, `erasures:replay` now also puts back entries of the e-mail and
WhatsApp suppression lists added after the backup (#2437, ADR-0210 section 7).
It adds or widens an entry and removes none. Migrations `sql/1700` and
`sql/1701` record them in the ledger, with the keyed recipient hash and no
address or number (an e-mail entry with an unkeyed hash stays a manual review); apply them before the next `export-erasures.sh` and before
`erasures:replay`. Give the replay `EMAIL_RECIPIENT_HASH_KEYS` and
`WHATSAPP_RECIPIENT_HASH_KEYS` of the application. Telegram opt-outs are still
reviewed by hand.

`POST /api/v1/email/suppressions` and `POST /api/v1/whatsapp/suppressions` now
answer with the id and reason of every matching entry when the recipient is
already suppressed (`matches`).
