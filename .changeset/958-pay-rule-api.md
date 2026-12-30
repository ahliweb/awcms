---
"awcms": minor
---

Pay rule sets and versions can be written through `/api/v1/hr-payroll/pay-rule-sets`
(Issue #958, `sql/1380`, `sql/1381`): one person drafts and edits, another publishes, with
the new permissions `hr_payroll.rules.read`, `.create` and `.publish` (the last one needs an
enrolled factor). A publication names the revision that was read and records one decision,
with a reason, for every finalized run of a period the version covers. The database compares
the two under the lock of a finalization, and refuses any other way to publish. At most 200
sets per tenant and 500 versions per set. No permission is granted to a role by the
migration. Payroll stays switched off, a run is still not calculated, and no rate is shipped.
