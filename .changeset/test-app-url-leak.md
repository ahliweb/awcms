---
"awcms": patch
---

Two integration test files set `APP_URL` for the whole process and did not put it back, and one test relied on a process that had not yet seen the `sql/1060` table. Both failed in the release workflow, which runs every file in one process. Test isolation only; no behavior change.
