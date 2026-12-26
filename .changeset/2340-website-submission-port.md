---
"awcms": minor
---

feat(website-engagement): another module can withdraw one submission without a person, and find the submissions of a contact (Issue #2340, ADR-0155 addendum of 26 December 2026). New capability `website_submission` 1.0.0, no HTTP route. Two reasons of the system, `consent_not_confirmed` and `erasure_request_executed`; the event `submission.withdrawn` may carry them, so a consumer that switches over the reasons must accept both. A legal hold wins. The search compares keyed hashes, answers ids only, and says `found_incomplete` when it cannot be sure. Migration `sql/1025` gives `awcms_worker` column rights for the withdrawal and a RESTRICTIVE policy that allows nothing else on a live submission. No new environment variable. A deployment that uses the search must keep `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS` while old submissions exist.
