---
"awcms": minor
---

A processing restriction (ADR-0203) now also holds the three archived histories: business scope assignment events, tenant status transitions and event replays. A row that names a restricted person, as the one who acted or as the holder of the assignment, is neither archived nor deleted until the request is refused, closed or lifted, and the dry run counts it as held. For a tenant status transition the operator's restriction in the platform tenant applies. New optional module contract field `restrictionHolds` (4.43.0). No migration. Archive files are kept with no time limit (Issue #1397).
