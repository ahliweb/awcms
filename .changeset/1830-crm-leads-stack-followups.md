---
"awcms": patch
---

chore(crm_leads): follow-ups of the notes / milestones / extensions / filter stack audit (Issue #1830). The query-budget suites of the crm_leads list and scope now count EXECUTED statements (new `countExecutedQueries` helper; the old counter counted composed template literals, fragments included) with ceilings tightened to the measured numbers. The retention reasons of the notes, milestone and extension-value tables state what is and is not automated (no window is invented; the O4 windows stay the controller's, a recommendation is recorded). The admin lead list shows only the filters its query applied (an unknown `source`, `category`, `owner` or `pipeline` in the URL is no longer echoed as an active filter). The DSAR runbook note for merged survivors and the `TRUNCATE` posture are recorded in the module README. No domain events and no tenant-scoped milestone types (owner decision of 8 December 2026).
