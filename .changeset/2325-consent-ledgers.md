---
"awcms": minor
---

An opt-out holds a new follow-up cadence whichever consent ledger it is in, not
only Telegram's (Issue #2325, ADR-0187, `sql/1020`). A module registers its own
ledger from its own migration, as one CHECK constraint on the domain
`awcms_crm_follow_up_contactable`; `security:readiness` checks every registered
ledger. A ledger that fails is an error and creates no task, and one that answers
`NULL` holds. The audit row of a stop names the module that called
`CrmFollowUpStopPort` (new optional `producerModule`, port 1.2.0); a caller that
does not give it is recorded as `unspecified`.
