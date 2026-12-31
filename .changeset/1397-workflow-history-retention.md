---
"awcms": minor
---

Workflow history is kept 1,825 days instead of 24 months (`sql/1480`, owner decision of 1 January 2027 on Issue #1397, amending ADR-0185). It applies to finished approval instances and ended delegations. The 120-month floors of HR corrections and procurement documents, the referrer rule, legal holds and the grants are unchanged, and `workflow:purge` stays off until it is enabled. The dry-run breakdown renames its two `24m` figures to `PastPeriod` (telemetry `breakdown_instancesFinishedPastPeriod`, `breakdown_delegationsEndedPastPeriod`).
