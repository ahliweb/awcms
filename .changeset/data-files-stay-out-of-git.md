---
"awcms": patch
---

ci: `bun run check` refuses the usual data files in Git: SQL that writes rows (a file in a migration folder may write up to 100), databases and their backups, tables such as CSV, and archives. `SECURITY.md` says what it does not see. A file that belongs in the repository is listed with a reason in `tools/ci/data-files/exceptions.json`. The agent rules in `AGENTS.md` follow template v1.20.0.
