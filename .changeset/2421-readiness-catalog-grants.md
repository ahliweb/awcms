---
"awcms": patch
---

`security:readiness` now reads the grants of other roles from the `pg_*` catalogs, so it gives the same answer on the application login (`awcms_app`) as on a superuser login (#2421).

- Before this change the application login saw no grant of those roles. A reviewed privilege could be reported as lost, and an extra privilege was not reported.
- The workflow retention check no longer fails with "permission denied" on the application login. The floor rows, which no application role may read, are reported as not checked.
- An installation that holds such an extra privilege now gets a `security:readiness` finding.
