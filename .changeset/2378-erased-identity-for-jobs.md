---
"awcms": minor
---

feat(crm-leads): a job of a product module can learn which former customers lost their name and contact points in the retention sweep, for the notice after the erasure (#2378). `CrmLeadPort` 1.7.0 adds `listIdentityErasedLeadIds` (ids in, ids out, no date and no value); the database function behind it (`sql/1081`) answers yes or no for one lead of the transaction's tenant, and no while a name or contact is there again. At most 1,000 ids a call. Ask at least daily; a person whose relationship is reported active, or whose conversion is reversed, before the next question is still missed. No job in AWCMS uses it.
