---
"awcms": patch
---

docs(email): retention decision for `awcms_email_suppression_list` (Issue #1689, epic #1397, owner decision of 6 Dec 2026, ADR-0179 answer 2): the suppression list has NO time limit, because an entry is a compliance record and deleting it by age would resume mail to someone who unsubscribed, complained or hard-bounced. The `email` module now declares that as a reasoned refusal (`exemptions.boundedByDesign`, with the growth ceiling and the removal paths), the table leaves the legacy ledger (101 to 100) and the PII inventory is renumbered. `tests/email-suppression-retention.test.ts` fails when an age-based delete or a worker `DELETE` grant appears. No schema, API, event or runtime behaviour change; nothing is purged.
