---
"awcms": patch
---

chore(admin): add `bun run admin:ux-rules:audit` (Refs #1786). It checks every System and product admin screen against the statically checkable rules of the admin UX rule set, prints a per-rule pass/fail table with `file:line` offenders, and exits non-zero on any finding. Rules 9 and 11 are listed as manual. The first run on main is recorded in `docs/awcms/audit-admin-screens-14-rules-2026-12-15.md` (en/id). The audit is not part of `bun run check` yet, because it fails on main today. No runtime behavior changes.
