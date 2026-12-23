---
"awcms": patch
---

ci: `bun run check` refuses data files in Git: SQL with inserted rows (a migration may seed up to 100), databases and their backups, tables such as CSV, and archives. A file that belongs in the repository is listed with a reason in `tools/ci/data-files/exceptions.json`. The agent rules in `AGENTS.md` follow template v1.20.0.
