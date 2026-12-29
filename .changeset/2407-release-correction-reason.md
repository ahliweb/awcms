---
"awcms": minor
---

The reason of an attendance correction can be included in a person's data export after a reviewer declares that it reveals nobody else (#2407). The default stays withheld, and the export now says in how many rows the reason is held back (`withheldValues`). A holder of `hr_workforce.corrections.release` (new, high-risk) and `hr_workforce.corrections.read` declares it with `POST /api/v1/hr-workforce/attendance-corrections/{id}/release-reason` and takes it back with `.../withhold-reason` (the employee the correction is about needs only the read permission for that); there is no screen for this step yet. The employee the correction is about, a support session and a machine credential cannot declare it.

**Operators:** no existing role gets `hr_workforce.corrections.release`; grant it to the reviewers, and run `bun run identity-access:permissions:backfill` for the owner role of an existing tenant. The migration `sql/1270` adds two columns and recreates one trigger (`sql/1271` adds the permission); no existing row is released.
