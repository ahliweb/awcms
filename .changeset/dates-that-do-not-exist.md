---
"awcms": patch
---

fix(api): a date that does not exist, such as `2026-13-01`, now answers 400 and names the field (#2287). Before, a month 13 or a day 45 made the date checks of the procurement reports, commission rules and accruals, and staff records throw an error. The year 0 passed the procurement checks and the lead funnel, but PostgreSQL refuses it. Both ended as a server error.
