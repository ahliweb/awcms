---
"awcms": patch
---

The purge of finished Telegram, push and WhatsApp rows now waits while the processing of the person is restricted, or asked to be (#2463, second step; no migration). Messages, delivery attempts, ended Telegram bindings and disabled push subscriptions of that person stay and go with the first run after the request is refused, closed or lifted. The coverage list of a restriction gains the line `message_purge`. WhatsApp messages that name no profile are still purged by age. Email has an entry of its own.

**Operators:** say in the privacy notice that these records of a restricted person are kept longer.
