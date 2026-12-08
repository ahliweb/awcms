---
"awcms": patch
---

test(omnichannel-inbox): query-plan budget for the realtime inbox counts, head, changes-since, cursor check and snapshot (#1595). The integration test runs the real functions over 50,000 synthetic conversations (three tenants, runtime role) and measures index tuples, heap tuples and buffer blocks against a written budget recorded in the module README (en/id); two controls drop the active-work and keyset indexes and prove the budget goes red. No schema change.
