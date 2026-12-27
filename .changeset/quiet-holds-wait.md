---
"awcms": patch
---

A legal hold now wins over a subject erasure on every table the erasure writes. Approving an erasure request is refused as a whole with `409 ERASURE_BLOCKED` when a hold on a lifecycle descriptor, or a tenant-wide hold, covers a row of the person; the response names the held descriptor keys, nothing is erased, and the request stays pending until the hold is released. A hold on the WhatsApp consent or suppression register also stops a recipient erasure.
