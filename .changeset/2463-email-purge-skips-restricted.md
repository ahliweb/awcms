---
"awcms": patch
---

The purge of finished email messages and delivery attempts now waits while the processing of the person is restricted, or asked to be (#2463, second step; migration `sql/1280`). An email row names an address and no person, so it is matched by address when the purge runs: rows sent to a login identifier or an email identifier of that person stay and go with the first run after the request is refused, closed or lifted. The line `message_purge` of the coverage list now names `email` too.

**Operators:** run the migration. It lets `awcms_worker` read the email rows of the profile identifiers. Mail to an address the person no longer has is not found, and mail to a shared address is kept longer; say in the privacy notice that these records of a restricted person are kept longer.
