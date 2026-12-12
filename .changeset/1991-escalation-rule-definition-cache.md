---
"awcms": patch
---

perf(crm_follow_up): the follow-up dispatch pass reads each rule revision once per pass instead of once per task (Issue #1991). `escalateDueTasks` and `dispatchDueNotices` share a pass-local `Map<revisionId, RuleDefinition | null>` created by `runFollowUpDispatchPass`, so a batch of 50 due tasks on 2 revisions costs 2 revision reads instead of up to 100. The cache dies with the pass (a later pass sees newly published rules) and is never shared across tenants. No change to escalation or notice semantics, lead-lock order, or any API.
