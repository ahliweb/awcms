---
"awcms": minor
---

Pay rule sets and versions can be written through `/api/v1/hr-payroll/pay-rule-sets`
(Issue #958, `sql/1380`, `sql/1381`): one person drafts and edits, another publishes, with
the new permissions `hr_payroll.rules.read`, `.create` and `.publish` (the last one needs an
enrolled factor and a recent step-up). A publication names the revision that was read and records one decision,
with a reason, for every affected run that is finalized by then: an end of the version does
not shorten that list, and the pay date or the month counts where the rule is selected by it.
The database compares the two under the lock of a finalization, and refuses a version that is
published by its author, its last editor or a support session. At most 200 sets per tenant and
500 versions per set, and 200 decisions with a reason of 250 characters per publication. No permission is granted to a role by the
migration. Payroll stays switched off, a run is still not calculated, and no rate is shipped.
