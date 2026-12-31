---
"awcms": patch
---

`security:readiness`: the critical check "No hardcoded secret" no longer fails on
15 lines that hold a label, a path, a role name or a placeholder. Each new
exclusion requires a specific shape, and the scan now reads every match on a
line that does not overlap an earlier one, instead of the first one only.
