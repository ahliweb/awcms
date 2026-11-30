---
"awcms": patch
---

test(hr-commission): the audit privacy assertion in the commission intake integration test is now structural (Issue #1547). It parsed nothing before and searched the whole JSON for the substring `1000`, which failed a correct audit row whenever a fixture UUID or the source-ref fingerprint contained those hex characters. The new `auditAttributesPrivacyViolations` helper asserts the exact attribute key set and compares forbidden nominal values leaf by leaf; it has pure unit tests (permitted `1000`-bearing UUID passes, an added nominal/base/rule/error field fails). No runtime change.
