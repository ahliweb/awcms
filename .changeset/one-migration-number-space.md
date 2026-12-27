---
"awcms": patch
---

Migrations of the base and of the apps that embed it share one number space. ADR-0130 used to reserve `001` to `899` for the base, which has not been true since 8 December 2026. A new migration takes a number above the highest one in `sql/`, and the area in its name says who owns it. No migration changes and the apply order is the same (#2231).
