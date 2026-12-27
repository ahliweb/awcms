---
"awcms": patch
---

A legal hold now wins over a subject erasure on every table the erasure writes. Approving an erasure request is refused as a whole with `409 ERASURE_BLOCKED` when a hold keeps a row of the person: a hold that names a descriptor of that table, a hold on any descriptor of the module for a table without one, or a tenant-wide hold. Nothing is erased and the request stays pending until the hold is released. The held descriptor keys are returned only to a caller who may read legal holds. A hold on the WhatsApp consent or suppression register also stops a recipient erasure, and both registers now say that a hold applies to them. Removing an entry of the WhatsApp suppression list by hand answers `409 LEGAL_HOLD_ACTIVE` while a hold on that list or on the tenant applies.
