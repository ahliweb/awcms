---
"awcms": minor
---

Commission lists follow the office of the caller. This changes what some users can do, so check it before the upgrade:

- **Who is affected:** a user who is assigned to an office, or who holds a commission permission through a role granted for one office. A user whose permission holds for the whole tenant sees and does what they did before.
- **Lists:** such a user sees the accruals and the refused intake requests of the employees who belong to that office, or to an office below it, today. An accrual of another office answers 404, also for approving, releasing, paying and voiding.
- **Rules and the intake switch:** such a user can still read them, but creating, changing, publishing and retiring a rule and turning the intake on or off now answer 403 `SCOPE_CONFINED`, because they change commission for every office. If an office manager did this until now, give the work to a user without an office assignment who holds the permission for the whole tenant.
- **Employees without an office** are visible to tenant-wide users only.
- **Subject export:** such a user gets a person's commission only when every employment of the person is covered; otherwise the table is listed under `withheld`.

An employee still sees all of their own commission.
