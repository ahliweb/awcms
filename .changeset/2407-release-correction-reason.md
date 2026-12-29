---
"awcms": minor
---

The reason of an attendance correction can be included in a person's data export after a reviewer declares that it reveals nobody else (#2407). The default stays withheld, and the export now says in how many rows the reason is held back (`withheldValues`). A holder of `hr_workforce.corrections.read` declares it with `POST /api/v1/hr-workforce/attendance-corrections/{id}/release-reason` and takes it back with `.../withhold-reason`; there is no screen for this step yet. The employee the correction is about, a support session and a machine credential cannot declare it.

**Operators:** whoever already holds `hr_workforce.corrections.read` can now make this declaration. Review who holds it. The migration `sql/1270` adds two columns and recreates one trigger; no existing row is released.

Module contract 4.36.0 adds the optional `SubjectDataDescriptor.releasableColumns`.
