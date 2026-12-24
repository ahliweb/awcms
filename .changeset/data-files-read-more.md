---
"awcms": patch
---

ci: the data file check finds more. It recognizes a SQLite file, a PostgreSQL backup and an SQL dump under another name, counts the rows that `MERGE`, `UPSERT` and a `SELECT` without a table write, and reads UTF-16 without a byte order mark. With `--range origin/main..HEAD` it also finds a data file that one commit adds and a later one takes out; CI does this for every pull request. `SECURITY.md` names what the check still does not see. The agent rules follow template v1.21.0: which wrapper a local CI run needs depends on the machine.
