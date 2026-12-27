---
"awcms": patch
---

test(crm-leads): the inbound-message intake test stamps its messages with the database's clock, as the rule is stamped. It failed now and then in CI, when a message and the rule were stored in the same millisecond. No product code changes.
