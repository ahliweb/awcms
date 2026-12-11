---
"awcms": patch
---

test(domain-event-runtime): pin the inventory of `appendDomainEvent` call sites and their per-aggregate serialisation status (#1976). `tests/domain-event-producer-ordering-inventory.test.ts` fails when a producer file is added or removed, a call count changes, an `L` file loses its lock statement, or the table in the module collaboration guarantees specification drifts from the inventory. No runtime behaviour changes.
