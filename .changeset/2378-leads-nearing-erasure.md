---
"awcms": minor
---

feat(crm-leads): a job of a product module can learn which leads the retention sweep erases within 96 hours, with one phone number each, so that people can be told before their data goes (#2378). `CrmLeadPort` 1.6.0 adds `listLeadsNearingErasure`; the database function behind it (`sql/1080`) answers no lead that is further away, under a legal hold or of another tenant. The job needs `CRM_LEADS_ENCRYPTION_KEYS`; no job in AWCMS uses it, and the sweep is unchanged. If you send such notices, run them for at least 4 days before the first real sweep.
